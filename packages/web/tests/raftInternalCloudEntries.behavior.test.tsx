// This fork: with RAFT_INTERNAL on (store/raftInternal.ts) the web shows none of the hosted
// service's own entry points: Raft's docs, getting the Raft apps, feedback to Raft's team, the
// open-in-app offers and the /download page. Off, they are where upstream has them.
import "./helpers/installResizeObserver";
import { afterEach, beforeEach, expect, test } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { DropdownMenu, DropdownMenuTrigger } from "@botiverse/raft-ui";
import type { ServerCapabilities } from "@botiverse/raft-shared";
import { TestIntlProvider } from "./helpers/intl";
import { HelpMenu } from "../src/components/layout/HelpMenu";
import { AboutSection } from "../src/features/settings/about/AboutSection";
import { OpenInAppOffers } from "../src/components/deeplinks/OpenInAppOffers";
import MobileDownloadChooserPage from "../src/pages/MobileDownloadChooserPage";
import { resetDesktopPlatformsForTest } from "../src/components/settings/DesktopDownloadOptions";
import { canOpenSettingsTab } from "../src/components/settings/settingsNavigation";
import { setRaftInternalForTests } from "../src/store/raftInternal";
import { HostedOnlyRoute } from "../src/components/layout/HostedOnlyRoute";
import { DeploymentUserLimitText } from "../src/components/ui/DeploymentUserLimitText";
import { screenshotWatermarkDomain } from "../src/utils/selectScreenshot";
import { useServerStore } from "../src/store/serverStore";

const SERVER = { id: "11111111-1111-4111-8111-111111111111", name: "efflora", slug: "efflora", avatarUrl: null, role: "owner" };

beforeEach(() => {
  useServerStore.setState({ current: SERVER, servers: [] } as never);
  resetDesktopPlatformsForTest(async () => ({ mac: { status: "available" }, linux: { status: "available" }, windows: { status: "available" } }));
});

afterEach(() => {
  cleanup();
  setRaftInternalForTests(false);
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function HelpHarness() {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger data-testid="help-trigger">Help</DropdownMenuTrigger>
      <HelpMenu servers={[]} onClose={() => setOpen(false)} showMobileAppBadge onMobileAppOpened={() => {}} onOpenMobileApp={() => {}} onOpenFeedback={() => {}} keyboardShortcuts />
    </DropdownMenu>
  );
}

async function helpItems(): Promise<string[]> {
  render(
    <MemoryRouter initialEntries={["/s/efflora"]}>
      <TestIntlProvider><HelpHarness /></TestIntlProvider>
    </MemoryRouter>,
  );
  fireEvent.click(screen.getByTestId("help-trigger"));
  const menu = await screen.findByRole("menu", { name: "Help & resources" });
  return within(menu).getAllByRole("menuitem").map((item) => item.textContent?.replace(/\s+/g, " ").trim() ?? "");
}

test("Help: no Raft documentation, Get the app or Feedback in the internal Raft; Keyboard shortcuts stays", async () => {
  setRaftInternalForTests(true);
  const items = await helpItems();
  expect(items.some((item) => item.includes("Raft documentation"))).toBe(false);
  expect(items).not.toContain("Get the app");
  expect(items).not.toContain("Feedback");
  expect(items.some((item) => item.includes("Keyboard shortcuts"))).toBe(true);
});

test("Help: with the switch off the hosted service's items are there", async () => {
  const items = await helpItems();
  expect(items.some((item) => item.includes("Raft documentation"))).toBe(true);
  expect(items).toContain("Get the app");
  expect(items).toContain("Feedback");
});

function renderAbout() {
  return render(<TestIntlProvider><AboutSection appVersion="1.0.0" /></TestIntlProvider>);
}

test("Settings › About: no Desktop or mobile app downloads in the internal Raft, the version and source link stay", () => {
  setRaftInternalForTests(true);
  const { container } = renderAbout();
  expect(container.querySelector("#desktop-app")).toBeNull();
  expect(screen.queryByTestId("mobile-download")).toBeNull();
  expect(screen.getByTestId("settings-about-source-code")).toBeTruthy();
});

test("Settings › About: with the switch off both downloads are offered", async () => {
  const { container } = renderAbout();
  // The Desktop options settle once the (stubbed) platforms read answers.
  await act(async () => {});
  expect(container.querySelector("#desktop-app")).not.toBeNull();
  expect(screen.getByTestId("mobile-download")).toBeTruthy();
});

test("the open-in-app offers render nothing in the internal Raft", () => {
  setRaftInternalForTests(true);
  const { container } = render(
    <MemoryRouter initialEntries={["/s/efflora"]}>
      <TestIntlProvider>
        <OpenInAppOffers slot="top" />
        <OpenInAppOffers slot="bottom" />
      </TestIntlProvider>
    </MemoryRouter>,
  );
  expect(container.innerHTML).toBe("");
});

test("/download goes home in the internal Raft", () => {
  setRaftInternalForTests(true);
  render(
    <MemoryRouter initialEntries={["/download"]}>
      <TestIntlProvider>
        <Routes>
          <Route path="/download" element={<MobileDownloadChooserPage />} />
          <Route path="/" element={<div data-testid="home" />} />
        </Routes>
      </TestIntlProvider>
    </MemoryRouter>,
  );
  expect(screen.getByTestId("home")).toBeTruthy();
});

test("Settings › Feedback can't be opened in the internal Raft (a link to it opens Account)", () => {
  const capabilities = {} as ServerCapabilities;
  expect(canOpenSettingsTab("feedback", capabilities)).toBe(true);
  setRaftInternalForTests(true);
  expect(canOpenSettingsTab("feedback", capabilities)).toBe(false);
  expect(canOpenSettingsTab("about", capabilities)).toBe(true);
});

// ── PR-E: what PR-D left ──

function hostedRoutes(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TestIntlProvider>
        <Routes>
          <Route path="/s/:slug/raftbench" element={<HostedOnlyRoute><div data-testid="raftbench" /></HostedOnlyRoute>} />
          <Route path="/s/:slug/release-notes" element={<HostedOnlyRoute><div data-testid="release-notes" /></HostedOnlyRoute>} />
          <Route path="/s/:slug" element={<div data-testid="server-home" />} />
        </Routes>
      </TestIntlProvider>
    </MemoryRouter>,
  );
}

test("RaftBench and release notes go to the Server's home in the internal Raft, as soon as the switch is known", () => {
  hostedRoutes("/s/efflora/raftbench");
  expect(screen.getByTestId("raftbench")).toBeTruthy();
  act(() => setRaftInternalForTests(true));
  expect(screen.getByTestId("server-home")).toBeTruthy();
  cleanup();
  hostedRoutes("/s/efflora/release-notes");
  expect(screen.getByTestId("server-home")).toBeTruthy();
  expect(screen.queryByTestId("release-notes")).toBeNull();
});

test("with the switch off RaftBench and release notes render", () => {
  hostedRoutes("/s/efflora/release-notes");
  expect(screen.getByTestId("release-notes")).toBeTruthy();
});

test("Settings › Feedback follows the switch the Settings panel reads (useRaftInternal), not only the module's value", () => {
  const capabilities = {} as ServerCapabilities;
  expect(canOpenSettingsTab("feedback", capabilities, true)).toBe(false);
  expect(canOpenSettingsTab("feedback", capabilities, false)).toBe(true);
  setRaftInternalForTests(true);
  expect(canOpenSettingsTab("feedback", capabilities, false)).toBe(true);
});

test("a screenshot's watermark names this deployment's address in the internal Raft, raft.build otherwise", () => {
  expect(screenshotWatermarkDomain()).toBe("raft.build");
  setRaftInternalForTests(true);
  expect(screenshotWatermarkDomain()).toBe(window.location.host || "Raft");
  expect(screenshotWatermarkDomain()).not.toBe("raft.build");
});

test("the user limit's sentence names no license and no address in the internal Raft", () => {
  render(<TestIntlProvider><DeploymentUserLimitText /></TestIntlProvider>);
  expect(screen.getByRole("link").getAttribute("href")).toMatch(/^mailto:/);
  cleanup();
  setRaftInternalForTests(true);
  render(<TestIntlProvider><div data-testid="limit"><DeploymentUserLimitText id="deploymentUserLimit.registerNotice" /></div></TestIntlProvider>);
  expect(screen.getByTestId("limit").textContent).toBe("This deployment has reached its member limit. Contact an administrator.");
  expect(screen.queryByRole("link")).toBeNull();
});
