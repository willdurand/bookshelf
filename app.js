class App {
  #list;
  #copyEl;
  #popoverMessageEl;
  #scanEl;
  #searchEl;
  #videoEl;
  #audioContext;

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
    // The audio context must be created from a user gesture, otherwise browsers
    // start it in a "suspended" state and no sound is ever played.
    if (window.AudioContext) {
      this.#audioContext ??= new window.AudioContext();
      await this.#audioContext.resume();
    }

    let stream;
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

    // Disable the scan button.
    this.#scanEl.disabled = true;

    // Make video element visible and start the stream.
    this.#videoEl.classList.add("visible");
    this.#videoEl.srcObject = stream;

    try {
      // The play() promise can reject, e.g. if the browser blocks autoplay.
      await this.#videoEl.play().catch((err) => {
        throw new Error(`could not start the video: ${err.message}`);
      });

      const isbn = await this.#readISBN();
      this.#emitBeep();
      this.#updateSearchValue(isbn);
      this.#hidePopoverMessage();
    } catch (err) {
      this.#showPopoverMessage(`Failed to read ISBN: ${err.message}`);
    } finally {
      // Stop the stream, hide the element and re-enable the scan button, even
      // if something went wrong.
      stream.getTracks().forEach((track) => track.stop());
      this.#videoEl.srcObject = null;
      this.#videoEl.classList.remove("visible");
      this.#scanEl.disabled = false;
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

  #isValidISBN13(isbn) {
    if (!/^\d{13}$/.test(isbn)) {
      return false;
    }

    const digits = [...isbn].map(Number);

    const checksum = digits
      .slice(0, 12)
      .reduce(
        (sum, digit, index) => sum + digit * (index % 2 === 0 ? 1 : 3),
        0,
      );

    const checkDigit = (10 - (checksum % 10)) % 10;

    return checkDigit === digits[12];
  }

  async #readISBN(timeout = 15000) {
    const detector = new BarcodeDetector({ formats: ["ean_13"] });
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
      const barcodes = await detector.detect(this.#videoEl);

      for (const barcode of barcodes) {
        // Detectors can return a value with extra data appended to the ISBN
        // (e.g. "978XXXXXXXXX 12345"), so we only keep the first part.
        const isbn = barcode.rawValue.split(" ")[0];

        if (this.#isValidISBN13(isbn)) {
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

    if (!App.#isPopoverSupported) {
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

  static #isPopoverSupported = "popover" in HTMLElement.prototype;
}

document.addEventListener("DOMContentLoaded", () => {
  new App();
});
