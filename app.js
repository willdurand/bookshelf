class App {
  static #isPopoverSupported = "popover" in HTMLElement.prototype;

  #list;
  #copyEl;
  #popoverMessageEl;
  #scanEl;
  #searchEl;
  #videoEl;
  #audioContext;
  // Set while a scan is in progress. It is used to ignore extra clicks on the
  // scan button and to let the user cancel the scan.
  #abortController = null;

  constructor() {
    this.#list = new List("books", {
      valueNames: ["isbn", "title", "authors", "year"],
    });
    this.#searchEl = document.querySelector('input[name="search"]');
    this.#popoverMessageEl = document.querySelector("#popover-message");

    const searchParams = new URLSearchParams(window.location.search);
    if (searchParams.has("search")) {
      const value = searchParams.get("search");
      this.#updateSearchValue(value);
    }

    // If we have access to media devices and to the Barcode API, we set up the
    // barcode scanning feature, otherwise we remove the button.
    this.#scanEl = document.querySelector("#scan");
    if ("mediaDevices" in navigator && "BarcodeDetector" in window) {
      this.#videoEl = document.querySelector("#stream");
      this.#scanEl.addEventListener(
        "click",
        this.#onScanButtonClick.bind(this),
      );
      // Clicking the video cancels the scan in progress.
      this.#videoEl.addEventListener("click", () =>
        this.#abortController?.abort(),
      );
    } else {
      this.#scanEl.remove();
    }

    // If we have access to the clipboard, we set up the copy-to-clipboard
    // feature, otherwise we remove the button.
    this.#copyEl = document.querySelector("#copy");
    if ("clipboard" in navigator) {
      this.#copyEl.addEventListener(
        "click",
        this.#onCopyButtonClick.bind(this),
      );
    } else {
      this.#copyEl.remove();
    }
  }

  async #onScanButtonClick() {
    // Ignore clicks while a scan is already starting or running. This must be
    // set synchronously, before the first `await`, otherwise a second click
    // could start another scan while the permission prompt is still open.
    if (this.#abortController) {
      return;
    }
    const abortController = new AbortController();
    this.#abortController = abortController;
    this.#scanEl.disabled = true;

    let stream;
    try {
      // The audio context must be created from a user gesture, otherwise
      // browsers start it in a "suspended" state and no sound is ever played.
      // The beep is optional so a failure here must not prevent scanning.
      if (window.AudioContext) {
        try {
          this.#audioContext ??= new window.AudioContext();
          await this.#audioContext.resume();
        } catch (err) {
          console.warn(`Could not start the audio context: ${err.message}`);
        }
      }

      // Create the detector before asking for the camera: the API can exist
      // while the `ean_13` format is unsupported on this platform, and we don't
      // want to turn the camera on just to fail afterwards.
      let detector;
      try {
        detector = await App.#createDetector();
      } catch (err) {
        this.#showPopoverMessage(
          `Barcode scanning is not available: ${err.message}`,
        );
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: "environment",
          },
        });
      } catch (err) {
        this.#showPopoverMessage(
          `Failed to get access to the camera: ${err.message}`,
        );
        return;
      }

      // Make video element visible and start the stream.
      this.#videoEl.classList.add("visible");
      this.#videoEl.srcObject = stream;

      try {
        // The play() promise can reject, e.g. if the browser blocks autoplay.
        await this.#videoEl.play().catch((err) => {
          throw new Error(`could not start the video: ${err.message}`);
        });

        const isbn = await this.#readISBN(detector, abortController.signal);
        this.#emitBeep();
        this.#updateSearchValue(isbn);
        this.#hidePopoverMessage();
      } catch (err) {
        // A cancellation requested by the user is not an error.
        if (!abortController.signal.aborted) {
          this.#showPopoverMessage(`Failed to read ISBN: ${err.message}`);
        }
      }
    } finally {
      // Stop the stream, hide the element and re-enable the scan button, even
      // if something went wrong.
      stream?.getTracks().forEach((track) => track.stop());
      if (this.#videoEl) {
        this.#videoEl.srcObject = null;
        this.#videoEl.classList.remove("visible");
      }
      this.#scanEl.disabled = false;
      this.#abortController = null;
    }
  }

  async #onCopyButtonClick() {
    // Disable the copy button.
    this.#copyEl.disabled = true;

    // Copy the content to the clipboard.
    try {
      await navigator.clipboard.writeText(this.#searchEl.value);
    } catch (err) {
      this.#copyEl.disabled = false;
      this.#showPopoverMessage(
        `Failed to write to the clipboard: ${err.message}`,
      );
      return;
    }

    const prevContent = this.#copyEl.textContent;
    this.#copyEl.textContent = "✅";
    setTimeout(() => {
      this.#copyEl.textContent = prevContent;
      this.#copyEl.disabled = false;
    }, 2000);
  }

  static async #createDetector() {
    const formats = ["ean_13"];
    const supported = await BarcodeDetector.getSupportedFormats();
    if (!formats.every((format) => supported.includes(format))) {
      throw new Error("the EAN-13 format is not supported");
    }

    return new BarcodeDetector({ formats });
  }

  // Valid ISBN-13s are EAN-13s that start with 978 or 979, and the last digit
  // is a check digit. This filters out other products' barcodes.
  static #isISBN13(value) {
    if (!/^97[89]\d{10}$/.test(value)) {
      return false;
    }

    const sum = [...value].reduce(
      (acc, digit, i) => acc + Number(digit) * (i % 2 === 0 ? 1 : 3),
      0,
    );
    return sum % 10 === 0;
  }

  async #readISBN(detector, signal, timeout = 15000) {
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      signal.throwIfAborted();

      const barcodes = await detector.detect(this.#videoEl);

      for (const barcode of barcodes) {
        // Detectors can return a value with extra data appended to the ISBN
        // (e.g. "978XXXXXXXXX 12345"), so we only keep the first part.
        const isbn = barcode.rawValue.split(" ")[0];
        if (App.#isISBN13(isbn)) {
          return isbn;
        }
      }

      await new Promise((resolve) => window.setTimeout(resolve, 500));
    }

    throw new Error("no barcode detected");
  }

  #updateSearchValue(value) {
    this.#searchEl.value = value;
    this.#list.search(value);

    const url = new URL(window.location);
    if (value) {
      url.searchParams.set("search", value);
    } else {
      url.searchParams.delete("search");
    }

    // We replace the current history entry instead of adding a new one,
    // otherwise the back button would walk through every searched value.
    window.history.replaceState(null, null, url);
  }

  #emitBeep() {
    if (!this.#audioContext) {
      return;
    }

    const gain = this.#audioContext.createGain();
    gain.gain.value = 0.1;
    gain.connect(this.#audioContext.destination);

    const oscillator = this.#audioContext.createOscillator();
    oscillator.type = "square";
    oscillator.frequency.value = 500;
    oscillator.connect(gain);

    oscillator.addEventListener("ended", () => gain.disconnect(), {
      once: true,
    });
    oscillator.start(this.#audioContext.currentTime);
    oscillator.stop(this.#audioContext.currentTime + 0.1);
  }

  #showPopoverMessage(message) {
    console.warn(message);

    // Without popover support, fall back to a blocking dialog so the user
    // still gets some feedback.
    if (!App.#isPopoverSupported) {
      window.alert(message);
      return;
    }

    this.#popoverMessageEl.textContent = message;

    // We only show the popover if it's not already open, otherwise a second
    // message would hide the first one.
    if (!this.#popoverMessageEl.matches(":popover-open")) {
      this.#popoverMessageEl.showPopover();
    }
  }

  #hidePopoverMessage() {
    if (
      !App.#isPopoverSupported ||
      !this.#popoverMessageEl.matches(":popover-open")
    ) {
      return;
    }

    this.#popoverMessageEl.hidePopover();
  }
}

document.addEventListener("DOMContentLoaded", () => {
  new App();
});
