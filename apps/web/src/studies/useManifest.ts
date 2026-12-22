import { useEffect, useState } from "react";

import { EMPTY_MANIFEST, loadManifest, type PromptAudioManifest } from "../speech/questionVoice";

/** Манифест записей origin: читается, только когда автор готовит голосовой пилот. */
export function useManifest(needed: boolean): PromptAudioManifest {
  const [manifest, set] = useState(EMPTY_MANIFEST);
  useEffect(() => {
    if (!needed) return;
    let current = true;
    void loadManifest().then((value) => {
      if (current) set(value);
    });
    return () => {
      current = false;
    };
  }, [needed]);
  return manifest;
}
