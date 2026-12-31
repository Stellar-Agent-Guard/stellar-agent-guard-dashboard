export interface MemoryWiperOptions {}

/**
 * Callback function signature for registered cleanup work.
 */
export type WiperCallback = () => void;

/** What one wipe did, so callers can assert the sensitive state was cleared. */
export interface WipeReport {
  /** Number of registered callbacks that were invoked. */
  callbacks: number;
  /** Callbacks that threw (the rest still ran). */
  failedCallbacks: number;
  /** Registered byte buffers that were overwritten and verified as all-zero. */
  buffersCleared: number;
  /** True when every registered buffer verified as cleared after the wipe. */
  buffersVerified: boolean;
  /** Whether browser sessionStorage was present and successfully cleared. */
  sessionStorageCleared: boolean;
}

/**
 * A small registry of cleanup work that must run when the session ends.
 *
 * Sensitive state comes in two shapes: callbacks that drop references and
 * closure-held secrets, and typed arrays that still hold bytes in memory. The
 * wiper runs both, overwrites buffers with zeroes and verifies the result
 * without ever logging or echoing buffer contents.
 */
class MemoryWiper {
  private callbacks = new Set<WiperCallback>();
  private buffers = new Set<Uint8Array>();

  /**
   * Register a cleanup function to be called on wipe.
   * @param cb - The cleanup callback function.
   * @returns A function to unregister the callback.
   */
  add(cb: WiperCallback): () => void {
    this.callbacks.add(cb);
    return () => this.callbacks.delete(cb);
  }

  /**
   * Register a mutable byte buffer that holds secret material.
   * @param buffer - The byte buffer to register.
   * @returns A function to unregister the buffer.
   */
  registerBuffer(buffer: Uint8Array): () => void {
    if (!(buffer instanceof Uint8Array)) {
      throw new TypeError("memoryWiper.registerBuffer expects a Uint8Array.");
    }
    this.buffers.add(buffer);
    return () => this.buffers.delete(buffer);
  }

  /**
   * Clear browser session storage if available.
   * @returns True if session storage was successfully cleared, false otherwise.
   */
  private clearSessionStorage(): boolean {
    if (typeof window !== "undefined" && window.sessionStorage) {
      try {
        window.sessionStorage.clear();
        return true;
      } catch {
        // Storage can be blocked (private mode, sandboxed frame); the wipe
        // still runs the callbacks and buffers below.
      }
    }
    return false;
  }

  /**
   * Execute all registered cleanup callbacks.
   * @returns An object containing the total callbacks run and the failure count.
   */
  private runCallbacks(): { callbacks: number; failedCallbacks: number } {
    let callbacks = 0;
    let failedCallbacks = 0;
    for (const cb of [...this.callbacks]) {
      callbacks += 1;
      try {
        cb();
      } catch {
        failedCallbacks += 1;
      }
    }
    return { callbacks, failedCallbacks };
  }

  /**
   * Zero out and verify all registered byte buffers.
   * @returns An object containing the count of successfully cleared buffers and verification status.
   */
  private runBuffers(): { buffersCleared: number; buffersVerified: boolean } {
    let buffersCleared = 0;
    let buffersVerified = true;
    for (const buffer of [...this.buffers]) {
      try {
        buffer.fill(0);
        if (buffer.every((byte) => byte === 0)) {
          buffersCleared += 1;
        } else {
          buffersVerified = false;
        }
      } catch {
        buffersVerified = false;
      }
    }
    return { buffersCleared, buffersVerified };
  }

  /**
   * Zero out sensitive state and run all registered cleanup callbacks.
   * @returns A report detailing what was cleared during the wipe.
   */
  wipe(): WipeReport {
    const sessionStorageCleared = this.clearSessionStorage();
    const { callbacks, failedCallbacks } = this.runCallbacks();
    const { buffersCleared, buffersVerified } = this.runBuffers();

    return {
      callbacks,
      failedCallbacks,
      buffersCleared,
      buffersVerified,
      sessionStorageCleared,
    };
  }

  /**
   * Bind the wiper to browser lifecycle events.
   * @returns A function to unregister the event listeners.
   */
  registerBrowserEvents(): () => void {
    if (typeof window === "undefined") return () => {};

    const handler = () => this.wipe();
    window.addEventListener("pagehide", handler);
    window.addEventListener("beforeunload", handler);

    return () => {
      window.removeEventListener("pagehide", handler);
      window.removeEventListener("beforeunload", handler);
    };
  }
}

const wiperInstance = new MemoryWiper();

export const memoryWiper = Object.assign(
  function memoryWiper(agentId: string, options?: { force?: boolean }): boolean {
    wiperInstance.wipe();
    return true;
  },
  {
    add: (cb: WiperCallback) => wiperInstance.add(cb),
    wipe: () => wiperInstance.wipe(),
    registerBuffer: (buffer: Uint8Array) => wiperInstance.registerBuffer(buffer),
    registerBrowserEvents: () => wiperInstance.registerBrowserEvents(),
  },
);

export const memoryWiperInstance = wiperInstance;
