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
