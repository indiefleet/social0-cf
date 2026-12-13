import type { DeliveryDTO, PostStatus } from "../../../src/shared/api";
import type { Tone } from "../components/ui";

export const POST_STATUS: Record<PostStatus, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" },
  scheduled: { label: "Scheduled", tone: "info" },
  publishing: { label: "Publishing", tone: "info" },
  published: { label: "Published", tone: "ok" },
  partial: { label: "Partly published", tone: "warn" },
  failed: { label: "Failed", tone: "danger" },
};

export const DELIVERY_STATUS: Record<DeliveryDTO["status"], { label: string; tone: Tone }> = {
  pending: { label: "Waiting", tone: "neutral" },
  running: { label: "Publishing", tone: "info" },
  published: { label: "Published", tone: "ok" },
  failed: { label: "Failed", tone: "danger" },
};
