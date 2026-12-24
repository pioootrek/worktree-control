import { FolderSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import type { RegistrationSnapshot } from "./registration-snapshot";

/**
 * With "All projects" only the Worktrees view reads the trees from Git by itself. Another view opened before it offers
 * that read, for the shown registrations nobody read yet.
 */
export function FindWorktrees({ snapshots, onDiscover }: {
  snapshots: ReadonlyArray<Pick<RegistrationSnapshot, "project" | "discovery">>;
  onDiscover: (registrationIds: readonly string[]) => void;
}) {
  const { t } = useI18n();
  const unread = snapshots.filter(({ discovery }) => discovery.result === null);
  if (unread.length === 0) return null;
  const loading = unread.some(({ discovery }) => discovery.loading);
  return <div data-find-worktrees className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm text-muted-foreground">
    <p role="status">{t(loading ? "discovery.loading" : "discovery.unread")}</p>
    <Button size="sm" variant="outline" disabled={loading} onClick={() => onDiscover(unread.map(({ project }) => project.id))}><FolderSearch aria-hidden />{t("discovery.find")}</Button>
  </div>;
}
