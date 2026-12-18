import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import {
  createDefaultConfig,
  defaultOptions,
  type MockState,
} from "./mocks/mockState";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const FIXTURE_PATH = path.join(__dirname, "fixtures", "sample.png");
export const E2E_FIXTURE_PATH = "/swiftmask/e2e/fixtures/sample.png";

export const DEFAULT_CONFIG = createDefaultConfig("/swiftmask/e2e/output");
export type MockOverrides = Partial<
  Omit<MockState, "listeners" | "calls" | "fixtureBytes">
>;

export async function installMock(page: Page, overrides?: MockOverrides) {
  const fixtureBytes = await readFile(FIXTURE_PATH);
  const { config, ...rest } = overrides ?? {};

  await page.addInitScript(
    ({ config, fixtureArray, rest }) => {
      localStorage.removeItem("swiftmask:nc-license-ack");
      window.__SWIFTMASK_MOCK__ = {
        config,
        listeners: {},
        calls: [],
        fixtureBytes: new Uint8Array(fixtureArray),
        ...rest,
      };
    },
    {
      config: config ?? DEFAULT_CONFIG,
      fixtureArray: Array.from(fixtureBytes),
      rest: { ...defaultOptions(), ...rest },
    },
  );
}

export async function boot(page: Page) {
  await page.goto("/");
  await expect(page.getByText(/Drop images or a folder/i)).toBeVisible();
}

export async function injectDrop(page: Page, paths: string[]) {
  await page.evaluate((dropPaths) => {
    const hook = window.__swiftmaskInjectDrop;
    if (!hook) {
      throw new Error("E2E drop hook not available");
    }
    hook(dropPaths);
  }, paths);
}

export async function bootAndLoadFixture(page: Page) {
  await boot(page);
  await injectDrop(page, [E2E_FIXTURE_PATH]);
  await expect(page.getByRole("button", { name: /process/i })).toBeEnabled();
}

export function commandArgs(page: Page, command: string) {
  return page.evaluate((name) => {
    const state = window.__SWIFTMASK_MOCK__;
    if (!state) throw new Error("SwiftMask mock state not available");
    return state.calls
      .filter((call) => call.cmd === name)
      .map((call) => call.args);
  }, command);
}

export function expectCommand(
  page: Page,
  command: string,
  args: unknown = expect.anything(),
) {
  return expect
    .poll(() => commandArgs(page, command), { timeout: 10_000 })
    .toContainEqual(args);
}

export function jobMatching(fields: Record<string, unknown>) {
  return { args: expect.objectContaining(fields) };
}

export async function emitMockEvent(
  page: Page,
  name: string,
  payload: unknown,
) {
  await page.evaluate(
    ({ name, payload }) => {
      const state = window.__SWIFTMASK_MOCK__;
      if (!state) {
        throw new Error("SwiftMask mock state not available");
      }
      for (const handler of state.listeners[name] ?? []) {
        handler({ payload });
      }
    },
    { name, payload },
  );
}
