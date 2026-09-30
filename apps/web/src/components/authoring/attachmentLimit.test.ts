import { describe, expect, it } from "vitest";

import { ApiError } from "../../api";
import { serverAttachmentLimit } from "./attachmentLimit";

describe("server attachment limit", () => {
  it("reads max_bytes of a 413 ATTACHMENT_TOO_LARGE error", () => {
    const error = new ApiError(413, "Attachment is too large", {
      code: "ATTACHMENT_TOO_LARGE",
      detail: { code: "ATTACHMENT_TOO_LARGE", message: "Attachment is too large", max_bytes: 2_097_152 },
    });
    expect(serverAttachmentLimit(error)).toBe(2_097_152);
  });

  it("ignores other errors and malformed details", () => {
    expect(serverAttachmentLimit(new ApiError(413, "Too large", { code: "ATTACHMENT_TOO_LARGE", detail: { max_bytes: "5" } }))).toBeNull();
    expect(serverAttachmentLimit(new ApiError(413, "Too large", { code: "ATTACHMENT_TOO_LARGE" }))).toBeNull();
    expect(serverAttachmentLimit(new ApiError(409, "Limit", { code: "ATTACHMENT_LIMIT", detail: { max_bytes: 10 } }))).toBeNull();
    expect(serverAttachmentLimit(new Error("network"))).toBeNull();
  });
});
