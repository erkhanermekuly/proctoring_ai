export function recognizeLocal(pcm: ArrayBuffer, language: "ru" | "kk", signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./speech.worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      cleanup();
      if (typeof data.text === "string" && data.text.length > 0) resolve(data.text);
      else reject(new Error("LOCAL_SPEECH_UNAVAILABLE"));
    };
    worker.onerror = () => { cleanup(); reject(new Error("LOCAL_SPEECH_UNAVAILABLE")); };
    worker.postMessage({ pcm, language }, [pcm]);
  });
}
