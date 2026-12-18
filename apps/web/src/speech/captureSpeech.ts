import captureUrl from "./capture.worklet.js?worker&url";

export async function captureSpeech(seconds: number, signal: AbortSignal) {
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > 30) throw new Error("RECORDING_LIMIT");
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {channelCount: 1}, video: false });
  let context: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let timer: number | undefined;
  const release = () => {
    clearTimeout(timer);
    worklet?.disconnect();
    worklet?.port.close();
    stream.getTracks().forEach(track => track.stop());
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  };
  try {
    signal.throwIfAborted();
    context = new AudioContext({sampleRate: 16000});
    await context.audioWorklet.addModule(captureUrl);
    await context.resume();
    signal.throwIfAborted();
    worklet = new AudioWorkletNode(context, "bounded-mono-capture", {
      channelCount: 1, channelCountMode: "explicit", processorOptions: {limit: seconds * 16000},
    });
    const node = worklet;
    const stop = () => node.port.postMessage("finish");
    let cleanup: () => void;
    const complete = new Promise<ArrayBuffer>((resolve, reject) => {
      const cancel = () => reject(new Error("CAPTURE_CANCELLED"));
      const done = () => {
        signal.removeEventListener("abort", cancel);
        stream.getAudioTracks()[0]?.removeEventListener("ended", cancel);
        release();
      };
      signal.addEventListener("abort", cancel, {once: true});
      stream.getAudioTracks()[0]?.addEventListener("ended", cancel, {once: true});
      node.onprocessorerror = cancel;
      node.port.onmessage = ({data}) => resolve(data);
      cleanup = done;
    }).finally(() => cleanup());
    context.createMediaStreamSource(stream).connect(node);
    node.connect(context.destination);
    timer = window.setTimeout(stop, seconds * 1000);
    return {complete, stop};
  } catch (error) {
    release();
    throw error;
  }
}
