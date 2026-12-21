"use client";

import { ArrowUp, Folder, FolderOpen, Home, LoaderCircle } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useI18n } from "@/i18n/provider";
import type { DirectoryListing } from "@/shared/contracts";

/**
 * What the installation dashboard browses the controller's directories with,
 * on the legacy `GET /api/directories`: in token mode the installation token
 * in the product header; in open mode no credential at all, which the
 * controller answers as the open installation. The open-mode marker is never
 * sent, and an open request carries no cookie. No other credential browses.
 */
export type DirectoryPickerAccess = { kind: "installation"; token: string } | { kind: "open" };

interface DirectoryPickerProps {
  access: DirectoryPickerAccess;
  value: string;
  onChange: (path: string) => void;
}

async function parseListing(response: Response, httpError: string): Promise<DirectoryListing> {
  const body = await response.json() as DirectoryListing & { error?: string };
  if (!response.ok) throw new Error(body.error ?? httpError);
  return body;
}

export function DirectoryPicker({ access, value, onChange }: DirectoryPickerProps) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** An installation session without its token yet is pending; an open session needs none. */
  const ready = access.kind === "open" || access.token !== "";

  const load = async (path?: string) => {
    if (!ready) {
      setError(t("dashboard.sessionPending"));
      return;
    }
    setLoading(true);
    setListing(null);
    setError(null);
    try {
      const query = path ? `?path=${encodeURIComponent(path)}` : "";
      const response = await fetch(`/api/directories${query}`, access.kind === "installation"
        ? {
          cache: "no-store",
          headers: {
            "Accept-Language": locale,
            "X-Worktree-Control-Token": access.token,
          },
        }
        : { cache: "no-store", credentials: "omit", headers: { "Accept-Language": locale } });
      setListing(await parseListing(response, t("http.error", { status: response.status })));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  const showBrowser = () => {
    setOpen(true);
    void load(value || undefined);
  };

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <Input
          id="repositoryPath"
          name="repositoryPath"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="/home/me/code/app"
          required
        />
        <Button type="button" variant="outline" onClick={showBrowser} disabled={!ready}>
          <FolderOpen aria-hidden />{t("common.browse")}
        </Button>
      </div>

      {open && (
        <div className="rounded-lg border bg-muted/20 p-3">
          <div className="mb-3 flex items-center gap-2">
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label={t("picker.parent")}
              disabled={!listing?.parent || loading}
              onClick={() => void load(listing?.parent ?? undefined)}
            >
              <ArrowUp aria-hidden />
            </Button>
            <p className="min-w-0 flex-1 truncate font-mono text-xs" title={listing?.current}>
              {listing?.current ?? t("picker.loadingDirectory")}
            </p>
            <Button type="button" size="sm" variant="ghost" onClick={() => void load()} disabled={loading}>
              <Home aria-hidden />{t("common.home")}
            </Button>
          </div>

          <ScrollArea className="h-52 rounded-md border bg-background/60">
            {loading ? (
              <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
                <LoaderCircle className="size-5 animate-spin motion-reduce:animate-none" aria-hidden />
                {t("picker.readingDirectories")}
              </div>
            ) : listing?.directories.length ? (
              <div className="p-1" aria-label={t("picker.directories")}>
                {listing.directories.map((directory) => (
                  <Button
                    key={directory.path}
                    type="button"
                    variant="ghost"
                    className="h-9 w-full justify-start px-2 font-normal"
                    onClick={() => void load(directory.path)}
                  >
                    <Folder className="text-indigo-300" aria-hidden />
                    <span className="truncate">{directory.name}</span>
                  </Button>
                ))}
              </div>
            ) : (
              <p className="p-6 text-center text-sm text-muted-foreground">{t("picker.noDirectories")}</p>
            )}
          </ScrollArea>

          {error && <p className="mt-2 text-sm text-destructive" role="alert">{error}</p>}
          <div className="mt-3 flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>{t("common.close")}</Button>
            <Button
              type="button"
              size="sm"
              disabled={!listing || loading}
              onClick={() => {
                if (listing) onChange(listing.current);
                setOpen(false);
              }}
            >
              {t("picker.selectDirectory")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
