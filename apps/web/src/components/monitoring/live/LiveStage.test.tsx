import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, values?: { name?: string }) => (values?.name ? `${key}:${values.name}` : key) }),
}));

import { LiveStage, LiveTile } from "./LiveStage";
import type { LiveStreamState } from "./useLiveStream";

const video = {} as MediaStream;
const state = (change: Partial<LiveStreamState>): LiveStreamState => ({
  state: "live", faceAlert: null, camera: video, screen: video, screenShare: "active", ...change,
});
const stage = (change: Partial<LiveStreamState>) => renderToStaticMarkup(<LiveStage stream={state(change)} name="Student" />);
const tile = (change: Partial<LiveStreamState>) => renderToStaticMarkup(<LiveTile stream={state(change)} name="Student" />);

describe("the student's monitor and camera for the proctor", () => {
  it("shows both videos; the monitor opens in full screen", () => {
    const html = stage({});
    expect(html).toContain("live.camera.screenOf:Student");
    expect(html).toContain("live.camera.cameraOf:Student");
    expect(html).toContain("live.screen.fullscreen");
    expect(html).not.toContain("live.screen.inactive");
    expect(html).not.toContain("live.screen.notRequired");
  });

  it("keeps the monitor's place and says so when the student does not share it", () => {
    const html = stage({ screen: null, screenShare: "inactive" });
    expect(html).toContain("live-stage-screen");
    expect(html).toContain("live.screen.inactive");
    expect(html).toContain("live.camera.cameraOf:Student");
    expect(html).not.toContain("live.screen.fullscreen");
  });

  it("explains that the exam does not ask for the monitor", () => {
    const html = stage({ screen: null, screenShare: "not_required" });
    expect(html).toContain("live.screen.notRequired");
    expect(html).not.toContain("live-stage-screen");
    // Nothing is claimed while the student's browser has not answered.
    expect(stage({ state: "connecting", camera: null, screen: null, screenShare: null })).not.toContain("live.screen");
  });

  it("says that the camera is lost while the monitor stays", () => {
    const html = stage({ camera: null });
    expect(html).toContain("live.camera.state.unavailable");
    expect(html).toContain("live.camera.screenOf:Student");
    expect(html).not.toContain("LIVE");
  });

  it("keeps the picture of the monitor free of marks and buttons", () => {
    const monitor = stage({ faceAlert: "MULTIPLE_FACES" }).match(/live-stage-screen">(.*?)<\/div>/)?.[1] ?? "";
    expect(monitor).toMatch(/^<video[^>]*><\/video>$/);
  });

  it("puts the face warning of a tile under the monitor, not over it", () => {
    const html = tile({ faceAlert: "MULTIPLE_FACES" });
    expect(html.indexOf("live.camera.screenOf:Student")).toBeGreaterThan(-1);
    expect(html.indexOf("wall-face-alert")).toBeGreaterThan(html.indexOf("live.camera.screenOf:Student"));
  });

  it("marks a wall tile only when the required monitor is missing", () => {
    expect(tile({})).toContain("live.camera.screenOf:Student");
    expect(tile({ screen: null, screenShare: "inactive" })).toContain("live.screen.inactiveShort");
    expect(tile({ screen: null, screenShare: "not_required" })).not.toContain("live.screen");
  });
});
