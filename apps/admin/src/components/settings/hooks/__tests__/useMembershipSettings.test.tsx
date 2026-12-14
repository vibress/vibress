/**
 * @vitest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMembershipSettings } from "../useMembershipSettings";
import {
  getStaffSettingsApi,
  updateSettingApi,
} from "../../../../lib/api/operations";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../../../lib/api/operations", () => ({
  getStaffSettingsApi: vi.fn(),
  updateSettingApi: vi.fn(),
}));

let latest: ReturnType<typeof useMembershipSettings> | null = null;
function Harness() {
  latest = useMembershipSettings();
  return (
    <output data-testid="stripe">
      {latest.settings.stripeConnected ? "connected" : "unconfigured"}
    </output>
  );
}

describe("useMembershipSettings authoritative Stripe status", () => {
  let node: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.mocked(updateSettingApi).mockResolvedValue({
      setting: { key: "currency", value: "EUR", classification: "public" },
    });
    node = document.createElement("div");
    document.body.appendChild(node);
    root = createRoot(node);
  });

  afterEach(() => {
    act(() => root.unmount());
    node.remove();
    latest = null;
    vi.resetAllMocks();
  });

  it("reports stripeConnected=false when backend capabilities report billing disabled", async () => {
    vi.mocked(getStaffSettingsApi).mockResolvedValue({
      namespaces: [
        {
          namespace: "billing",
          settings: [{ key: "currency", value: "USD", classification: "public" }],
        },
      ],
      capabilities: {
        billing: { enabled: false, provider: "unconfigured" },
      },
    });

    await act(async () => root.render(<Harness />));
    expect(latest?.settings.stripeConnected).toBe(false);
    expect(node.textContent).toBe("unconfigured");
  });

  it("reports stripeConnected=true when backend capabilities report billing enabled", async () => {
    vi.mocked(getStaffSettingsApi).mockResolvedValue({
      namespaces: [
        {
          namespace: "billing",
          settings: [{ key: "currency", value: "USD", classification: "public" }],
        },
      ],
      capabilities: {
        billing: { enabled: true, provider: "stripe" },
      },
    });

    await act(async () => root.render(<Harness />));
    expect(latest?.settings.stripeConnected).toBe(true);
    expect(node.textContent).toBe("connected");
  });

  it("defaults stripeConnected=false when capabilities are omitted and never marks it dirty", async () => {
    vi.mocked(getStaffSettingsApi).mockResolvedValue({
      namespaces: [],
    });

    await act(async () => root.render(<Harness />));
    expect(latest?.settings.stripeConnected).toBe(false);
    await act(async () => latest?.updateField("stripeConnected", true));
    expect(latest?.isDirty).toBe(false);
  });
});
