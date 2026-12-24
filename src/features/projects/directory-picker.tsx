"use client";

import { ArrowUp, Folder, FolderOpen, Home, LoaderCircle } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useI18n } from "@/i18n/provider";
import { systemFailureMessage, type SystemSession } from "@/features/system/system-session";
import type { SystemResult } from "@/shared/contracts/system-results";

interface DirectoryPickerProps {
  session: SystemSession;
  value: string;
  onChange: (path: string) => void;
  invalid?: boolean;
  describedBy?: string;
}

/** The repository path, typed or chosen from the controller's directories (`directory.browse`). */
export function DirectoryPicker({ session, value, onChange, invalid = false, describedBy }: DirectoryPickerProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [listing, setListing] = useState<SystemResult<"directory.browse"> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = async (path?: string) => {
    setLoading(true);
    setListing(null);
    setError(null);
    try {
      setListing(await session.read("directory.browse", path ? { path } : {}));
    } catch (cause) {
      setError(systemFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      setLoading(false);
    }
  };

  /** The focused button goes away with the browser; the path it filled takes the focus. */
  const close = () => { setOpen(false); input.current?.focus(); };

  const showBrowser = () => {
    setOpen(true);
    void load(value || undefined);
  };

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <Input
          ref={input}
          id="repositoryPath"
          name="repositoryPath"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="/home/me/code/app"
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          required
        />
        <Button type="button" variant="outline" onClick={showBrowser}>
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
              {listing?.current ?? (loading ? t("picker.loadingDirectory") : null)}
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
                    <Folder className="text-muted-foreground" aria-hidden />
                    <span className="truncate">{directory.name}</span>
                  </Button>
                ))}
              </div>
            ) : error ? null : (
              <p className="p-6 text-center text-sm text-muted-foreground">{t("picker.noDirectories")}</p>
            )}
          </ScrollArea>

          {listing?.truncated && !loading && <p className="mt-2 text-xs text-muted-foreground" data-listing-truncated>{t("picker.truncated")}</p>}
          {error && <p className="mt-2 text-sm text-destructive" role="alert">{error}</p>}
          <div className="mt-3 flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={close}>{t("common.close")}</Button>
            <Button
              type="button"
              size="sm"
              disabled={!listing || loading}
              onClick={() => {
                if (listing) onChange(listing.current);
                close();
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
