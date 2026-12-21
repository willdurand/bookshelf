// Low and short for a book we already know, higher for a new one.
const BEEP_KNOWN = { frequency: 500, duration: 0.1 };
const BEEP_NEW = { frequency: 1000, duration: 0.1 };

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
  #batchEl;
  #batchStopEl;
  #pendingEl;
  #pendingSectionEl;
  #batchStopRequested = false;

  static #PENDING_KEY = "pending-isbns";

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
      this.#setupBatchUI();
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

  async #prepareAudio() {
    // The audio context must be created from a user gesture, otherwise browsers
    // start it in a "suspended" state and no sound is ever played. The beep is
    // optional so a failure here must not prevent scanning.
    if (window.AudioContext) {
      try {
        this.#audioContext ??= new window.AudioContext();
        await this.#audioContext.resume();
      } catch (err) {
        console.warn(`Could not start the audio context: ${err.message}`);
      }
    }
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

  // Opens the camera and starts the video. Returns the stream, or null (after
  // showing a message) when it failed.
  async #openCamera() {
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
      return null;
    }

    // Make video element visible and start the stream.
    this.#videoEl.classList.add("visible");
    this.#videoEl.srcObject = stream;

    try {
      // The play() promise can reject, e.g. if the browser blocks autoplay.
      await this.#videoEl.play().catch((err) => {
        throw new Error(`could not start the video: ${err.message}`);
      });
    } catch (err) {
      this.#closeCamera(stream);
      throw err;
    }

    return stream;
  }

  #closeCamera(stream) {
    stream.getTracks().forEach((track) => track.stop());
    this.#videoEl.srcObject = null;
    this.#videoEl.classList.remove("visible");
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

    // Disable the scan buttons.
    this.#setScanButtonsDisabled(true);

    let stream;
    try {
      await this.#prepareAudio();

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

      stream = await this.#openCamera();
      if (!stream) {
        return;
      }

      const isbn = await this.#readISBN(detector, abortController.signal);
      this.#emitBeep();
      this.#updateSearchValue(isbn);
      this.#hidePopoverMessage();
    } catch (err) {
      // A cancellation requested by the user is not an error.
      if (!abortController.signal.aborted) {
        this.#showPopoverMessage(`Failed to read ISBN: ${err.message}`);
      }
    } finally {
      // Stop the stream, hide the element and re-enable the scan buttons, even
      // if something went wrong.
      if (stream) {
        this.#closeCamera(stream);
      }
      this.#setScanButtonsDisabled(false);
      this.#abortController = null;
    }
  }

  #setScanButtonsDisabled(disabled) {
    this.#scanEl.disabled = disabled;
    this.#batchEl.disabled = disabled;
  }

  // Batch mode: keep the camera open and record every scanned ISBN that is not
  // in the collection. One beep = already known, three beeps = new book.
  #setupBatchUI() {
    this.#batchEl = document.querySelector("#batch");
    this.#batchEl.addEventListener(
      "click",
      this.#onBatchButtonClick.bind(this),
    );

    this.#batchStopEl = document.querySelector("#batch-stop");
    this.#batchStopEl.addEventListener("click", () => {
      this.#batchStopRequested = true;
    });

    this.#pendingSectionEl = document.querySelector("#pending-section");
    this.#pendingEl = document.querySelector("#pending");

    document
      .querySelector("#pending-copy")
      .addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(this.#loadPending().join("\n"));
        } catch (err) {
          this.#showPopoverMessage(
            `Failed to write to the clipboard: ${err.message}`,
          );
        }
      });

    document.querySelector("#pending-clear").addEventListener("click", () => {
      if (window.confirm("Clear the whole pending list?")) {
        this.#savePending([]);
        this.#renderPending();
      }
    });

    this.#renderPending();
  }

  async #onBatchButtonClick() {
    // Ignore clicks while a scan is already starting or running. This must be
    // set synchronously, before the first `await`, otherwise a second click
    // could start another scan while the permission prompt is still open.
    if (this.#abortController) {
      return;
    }
    const abortController = new AbortController();
    this.#abortController = abortController;

    // Disable the scan buttons.
    this.#setScanButtonsDisabled(true);
    this.#batchStopRequested = false;

    let stream;
    try {
      await this.#prepareAudio();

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

      stream = await this.#openCamera();
      if (!stream) {
        return;
      }

      this.#hidePopoverMessage();
      this.#batchStopEl.hidden = false;
      await this.#batchLoop(detector, abortController.signal);
    } catch (err) {
      // A cancellation requested by the user is not an error.
      if (!abortController.signal.aborted) {
        this.#showPopoverMessage(`Batch scan failed: ${err.message}`);
      }
    } finally {
      if (stream) {
        this.#closeCamera(stream);
      }
      this.#batchStopEl.hidden = true;
      this.#setScanButtonsDisabled(false);
      this.#abortController = null;
      this.#renderPending();
    }
  }

  async #batchLoop(detector, signal) {
    const known = this.#collectionISBNs();
    const pending = new Set(this.#loadPending());
    // Last time each ISBN was in front of the camera. An ISBN is only handled
    // again once it has been out of view for a while, otherwise holding a book
    // still would beep over and over.
    const lastSeen = new Map();
    const gone = 1500;
    let added = 0;

    while (!this.#batchStopRequested) {
      signal.throwIfAborted();

      const barcodes = await detector.detect(this.#videoEl);
      const now = Date.now();

      for (const barcode of barcodes) {
        // Detectors can return a value with extra data appended to the ISBN
        // (e.g. "978XXXXXXXXX 12345"), so we only keep the first part.
        const isbn = barcode.rawValue.split(" ")[0];
        if (!App.#isISBN13(isbn)) {
          continue;
        }

        const seenAt = lastSeen.get(isbn);
        lastSeen.set(isbn, now);
        if (seenAt !== undefined && now - seenAt < gone) {
          continue;
        }

        if (known.has(isbn) || pending.has(isbn)) {
          this.#emitBeep(BEEP_KNOWN);
        } else {
          this.#emitBeep(BEEP_NEW);
          pending.add(isbn);
          this.#addPending(isbn);
          added++;
          this.#batchStopEl.textContent = `Stop (${added} new)`;
        }
      }

      await new Promise((resolve) => window.setTimeout(resolve, 150));
    }
  }

  #collectionISBNs() {
    // Note: List.js values() returns innerHTML, so we read the text instead.
    const isbns = new Set();
    for (const item of this.#list.items) {
      const text = item.elm?.querySelector(".isbn")?.textContent ?? "";
      const isbn = App.#toISBN13(text);
      if (isbn) {
        isbns.add(isbn);
      }
    }
    return isbns;
  }

  // Normalizes an ISBN-10 or ISBN-13 (possibly with hyphens or other text) to
  // an ISBN-13, because that's what the barcodes contain.
  static #toISBN13(text) {
    const digits = text.replace(/[^0-9Xx]/g, "").toUpperCase();
    if (/^\d{13}$/.test(digits)) {
      return digits;
    }
    if (/^\d{9}[\dX]$/.test(digits)) {
      const base = `978${digits.slice(0, 9)}`;
      let sum = 0;
      for (let i = 0; i < 12; i++) {
        sum += Number(base[i]) * (i % 2 ? 3 : 1);
      }
      return base + ((10 - (sum % 10)) % 10);
    }
    return null;
  }

  #loadPending() {
    try {
      const value = JSON.parse(localStorage.getItem(App.#PENDING_KEY));
      return Array.isArray(value)
        ? value.filter((v) => typeof v === "string")
        : [];
    } catch {
      return [];
    }
  }

  #savePending(entries) {
    try {
      localStorage.setItem(App.#PENDING_KEY, JSON.stringify(entries));
    } catch (err) {
      this.#showPopoverMessage(
        `Failed to save the pending list: ${err.message}`,
      );
    }
  }

  #addPending(isbn) {
    const isbns = this.#loadPending();
    if (!isbns.includes(isbn)) {
      isbns.push(isbn);
      this.#savePending(isbns);
    }
  }

  #renderPending() {
    // Books added to the collection since they were scanned are not pending
    // anymore, so we hide them.
    const known = this.#collectionISBNs();
    const all = this.#loadPending();
    const isbns = all.filter((isbn) => !known.has(isbn));
    if (isbns.length !== all.length) {
      this.#savePending(isbns);
    }

    this.#pendingSectionEl.hidden = !isbns.length;
    document.querySelector("#pending-count").textContent = isbns.length;

    this.#pendingEl.replaceChildren(
      ...isbns.map((isbn) => {
        const li = document.createElement("li");
        const link = document.createElement("a");
        link.href = `?search=${isbn}`;
        link.textContent = isbn;

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "outline secondary";
        remove.textContent = "✕";
        remove.addEventListener("click", () => {
          this.#savePending(this.#loadPending().filter((i) => i !== isbn));
          this.#renderPending();
        });

        li.append(link, " ", remove);
        return li;
      }),
    );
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

  #emitBeep({ frequency, duration } = BEEP_KNOWN) {
    if (!this.#audioContext) {
      return;
    }

    const gain = this.#audioContext.createGain();
    gain.gain.value = 0.1;
    gain.connect(this.#audioContext.destination);

    const oscillator = this.#audioContext.createOscillator();
    oscillator.type = "square";
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);

    oscillator.addEventListener("ended", () => gain.disconnect(), {
      once: true,
    });
    oscillator.start(this.#audioContext.currentTime);
    oscillator.stop(this.#audioContext.currentTime + duration);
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
