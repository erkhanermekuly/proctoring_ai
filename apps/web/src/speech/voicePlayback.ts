/** Проигрывание вопроса: записанный файл или голос устройства. Blob URL живёт до `dispose`. */
export interface PlaybackEvents {
  onStart(): void;
  /** `finished` — реплика доиграла до конца, а не остановлена. */
  onStop(finished: boolean): void;
  onError(): void;
}

export interface Playback {
  readonly active: boolean;
  start(): Promise<void>;
  stop(): void;
  dispose(): void;
}

export function audioPlayback(blob: Blob, rate: number, events: PlaybackEvents): Playback {
  const audio = new Audio();
  const url = URL.createObjectURL(blob);
  audio.src = url;
  audio.playbackRate = rate;
  audio.onplaying = () => events.onStart();
  audio.onpause = () => {
    if (!audio.ended) events.onStop(false);
  };
  audio.onended = () => events.onStop(true);
  audio.onerror = () => events.onError();
  return {
    get active() {
      return !audio.paused;
    },
    start: () => audio.play(),
    stop: () => {
      audio.pause();
      audio.currentTime = 0;
    },
    dispose: () => {
      audio.onplaying = audio.onpause = audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      URL.revokeObjectURL(url);
    },
  };
}

export function devicePlayback(
  text: string,
  voice: SpeechSynthesisVoice,
  rate: number,
  events: PlaybackEvents,
  synthesis: SpeechSynthesis = window.speechSynthesis,
): Playback {
  let current: SpeechSynthesisUtterance | null = null;
  const release = (utterance: SpeechSynthesisUtterance) => {
    utterance.onstart = utterance.onend = utterance.onerror = null;
    if (current === utterance) current = null;
  };
  return {
    get active() {
      return current !== null;
    },
    start: async () => {
      // Сетевой голос не используется, даже если браузер подменил его после выбора.
      if (voice.localService !== true) throw new Error("REMOTE_VOICE");
      synthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.rate = rate;
      utterance.onstart = () => events.onStart();
      utterance.onend = () => {
        release(utterance);
        events.onStop(true);
      };
      utterance.onerror = (event) => {
        release(utterance);
        if (event.error === "canceled" || event.error === "interrupted") events.onStop(false);
        else events.onError();
      };
      current = utterance;
      synthesis.speak(utterance);
    },
    stop: () => {
      const utterance = current;
      if (!utterance) return;
      release(utterance);
      synthesis.cancel();
      events.onStop(false);
    },
    dispose: () => {
      const utterance = current;
      if (!utterance) return;
      release(utterance);
      synthesis.cancel();
    },
  };
}
