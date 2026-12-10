// The rail's Help & resources menu is raft-ui's DropdownMenu (#proj-workspace:#454):
// the same items in the same order, each a menu item the arrow keys reach;
// an item runs its action and closes the menu. (This fork: no Join community;
// the community module is gone.)
import "./helpers/installResizeObserver";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { DropdownMenu, DropdownMenuTrigger } from "@botiverse/raft-ui";
import { TestIntlProvider } from "./helpers/intl";
import { HelpMenu } from "../src/components/layout/HelpMenu";
import { useServerStore } from "../src/store/serverStore";

const SERVER = { id: "11111111-1111-4111-8111-111111111111", name: "Raft HQ", slug: "hq", avatarUrl: null, role: "owner" };

beforeEach(() => {
  useServerStore.setState({ current: SERVER, servers: [] } as never);
});

afterEach(() => {
  cleanup();
  useServerStore.setState(useServerStore.getInitialState(), true);
});

function Harness(props: { onMobileAppOpened?: () => void; onOpenMobileApp?: () => void; showMobileAppBadge?: boolean; keyboardShortcuts?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger data-testid="help-trigger">Help</DropdownMenuTrigger>
      <HelpMenu
        servers={[]}
        onClose={() => setOpen(false)}
        showMobileAppBadge={props.showMobileAppBadge ?? false}
        onMobileAppOpened={props.onMobileAppOpened ?? (() => {})}
        onOpenMobileApp={props.onOpenMobileApp ?? (() => {})}
        onOpenFeedback={() => {}}
        keyboardShortcuts={props.keyboardShortcuts ?? true}
      />
    </DropdownMenu>
  );
}

function renderHelp(props: Parameters<typeof Harness>[0] = {}) {
  render(
    <MemoryRouter initialEntries={["/s/hq"]}>
      <TestIntlProvider><Harness {...props} /></TestIntlProvider>
    </MemoryRouter>,
  );
}

async function openHelp() {
  fireEvent.click(screen.getByTestId("help-trigger"));
  return screen.findByRole("menu", { name: "Help & resources" });
}

test("Help lists the same items in the same order, each a menu item, with the shortcut and the app's dot", async () => {
  renderHelp({ showMobileAppBadge: true });
  const menu = await openHelp();
  expect(menu.getAttribute("data-testid")).toBe("left-rail-help-menu");
  expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.replace(/\s+/g, " ").trim())).toEqual([
    expect.stringContaining("Raft documentation"),
    expect.stringContaining("Keyboard shortcuts"),
    "Get the app",
    "Feedback",
  ]);
  expect(within(menu).getByTestId("help-menu-keyboard-shortcuts").getAttribute("aria-keyshortcuts")).toBeTruthy();
  expect(within(menu).getByTestId("help-menu-mobile-app-badge")).toBeTruthy();
});

test("Keyboard shortcuts is only offered where the panel can open", async () => {
  renderHelp({ keyboardShortcuts: false });
  const menu = await openHelp();
  expect(within(menu).queryByTestId("help-menu-keyboard-shortcuts")).toBeNull();
  expect(within(menu).getAllByRole("menuitem")).toHaveLength(3);
});

test("the arrow keys move between the items", async () => {
  renderHelp();
  const menu = await openHelp();
  const items = within(menu).getAllByRole("menuitem");
  fireEvent.keyDown(menu, { key: "ArrowDown" });
  await waitFor(() => expect(items.some((item) => item.hasAttribute("data-highlighted"))).toBe(true));
  const first = items.findIndex((item) => item.hasAttribute("data-highlighted"));
  fireEvent.keyDown(document.activeElement ?? menu, { key: "ArrowDown" });
  await waitFor(() => expect(items[first + 1]!.hasAttribute("data-highlighted")).toBe(true));
});

test("Get the app marks the dot seen, opens the app page and closes the menu", async () => {
  const onMobileAppOpened = vi.fn();
  const onOpenMobileApp = vi.fn();
  renderHelp({ onMobileAppOpened, onOpenMobileApp, showMobileAppBadge: true });
  const menu = await openHelp();
  fireEvent.click(within(menu).getByTestId("help-menu-get-app"));
  expect(onMobileAppOpened).toHaveBeenCalledTimes(1);
  expect(onOpenMobileApp).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});
