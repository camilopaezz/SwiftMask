import { beforeEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { licenseUrlFor } from "./licenseUrls";
import type { ModelMeta } from "./models";
import { MODEL_REGISTRY } from "./models.generated";
import {
  getNcLicenseModalCopy,
  hasNcLicenseAck,
  isNonCommercialModel,
  NC_LICENSE_ACK_KEY,
  needsNcLicenseAck,
  setNcLicenseAck,
} from "./ncLicense";

function meta(id: string, overrides: Partial<ModelMeta> = {}): ModelMeta {
  const base = MODEL_REGISTRY.find((m) => m.id === id);
  if (!base) {
    throw new Error(`unknown model id: ${id}`);
  }
  return { ...base, downloaded: false, ...overrides };
}

describe("isNonCommercialModel", () => {
  it("detects NC from the license field", () => {
    expect(isNonCommercialModel(meta("rmbg-1.4"))).toBe(true);
    expect(isNonCommercialModel(meta("rmbg-2.0"))).toBe(true);
  });

  it("returns false for commercial licenses", () => {
    expect(isNonCommercialModel(meta("u2netp"))).toBe(false);
  });
});

describe("NC license acknowledgment", () => {
  beforeEach(() => localStorage.removeItem(NC_LICENSE_ACK_KEY));

  it("starts unacknowledged", () => {
    expect(hasNcLicenseAck()).toBe(false);
    expect(localStorage.getItem(NC_LICENSE_ACK_KEY)).toBeNull();
  });

  it("persists a global acknowledgment", () => {
    setNcLicenseAck();
    expect(hasNcLicenseAck()).toBe(true);
    expect(localStorage.getItem(NC_LICENSE_ACK_KEY)).toBe("1");
  });
});

describe("needsNcLicenseAck", () => {
  beforeEach(() => localStorage.removeItem(NC_LICENSE_ACK_KEY));

  it("requires acknowledgment on first NC download only", () => {
    expect(needsNcLicenseAck(meta("rmbg-1.4"))).toBe(true);
    setNcLicenseAck();
    expect(needsNcLicenseAck(meta("rmbg-2.0"))).toBe(false);
  });

  it("skips when the model is already on disk", () => {
    expect(needsNcLicenseAck(meta("rmbg-1.4", { downloaded: true }))).toBe(
      false,
    );
  });

  it("skips for commercial models", () => {
    expect(needsNcLicenseAck(meta("isnet-general-use"))).toBe(false);
  });
});

describe("getNcLicenseModalCopy", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("uses the shared CC BY-NC 4.0 license URL", () => {
    const copy = getNcLicenseModalCopy();
    expect(copy.licenseLabel).toBe(i18n.t("ncLicense.licenseLabel"));
    expect(copy.licenseUrl).toBe(licenseUrlFor("CC BY-NC 4.0"));
  });
});
