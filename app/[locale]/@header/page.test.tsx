import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { siteConfig } from "@/lib/site-config";
import HeaderPage from "./page";

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }), signOut: vi.fn() }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key, useLocale: () => "en" }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/",
}));
vi.mock("@/i18n/routing", () => ({ routing: { locales: ["en", "ja"], defaultLocale: "en" } }));
vi.mock("@/components/_standard/SidebarContext", () => ({ useSidebar: () => ({ isOpen: false, toggle: vi.fn() }) }));
vi.mock("@/components/_standard/NotificationBell", () => ({ default: () => null }));
vi.mock("@/components/ui", () => ({ AppAutocomplete: () => null }));

const original = { ...siteConfig };

describe("Header branding", () => {
  afterEach(() => {
    Object.assign(siteConfig, original);
  });

  it("shows the header text, not the tab title", () => {
    Object.assign(siteConfig, { title: "Tab title", headerTitle: "Header text" });
    render(<HeaderPage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Header text$/);
  });

  it("shows the header icon left of the text, hidden from assistive technology", () => {
    Object.assign(siteConfig, { icon: "/tab.svg", headerIcon: "/header.svg" });
    render(<HeaderPage />);
    const icon = screen.getByTestId("header-icon");
    expect(icon).toHaveAttribute("src", "/header.svg");
    expect(icon).toHaveAttribute("alt", "");
    expect(icon.nextElementSibling).toBe(screen.getByRole("heading", { level: 1 }));
  });

  it("shows no icon when none is configured", () => {
    Object.assign(siteConfig, { headerIcon: undefined });
    render(<HeaderPage />);
    expect(screen.queryByTestId("header-icon")).toBeNull();
  });
});
