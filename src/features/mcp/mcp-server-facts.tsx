import { CopyButton } from "@/components/copy-button";
import { Value } from "@/components/value";
import { useI18n } from "@/i18n/provider";
import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";

const CLIENT_COMMAND = "worktree-control config mcp";

/** How an agent reaches the MCP server. */
export function McpServerFacts({ server, listen }: { server: McpDiagnosticsDto["server"]; listen?: string }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {server.endpoint ? <Value kind="url" value={server.endpoint} label={t("mcp.endpoint")} />
          : <p className="text-xs"><span className="block text-muted-foreground">{t("mcp.endpoint")}</span>—</p>}
        {listen && <Value kind="url" value={listen} label={t("accountSystem.listen")} />}
      </div>
      <dl className="grid grid-cols-2 gap-x-5 gap-y-3 text-xs sm:grid-cols-3">
        {[
          [t("mcp.transport"), t("mcp.streamableHttp")],
          [t("mcp.network"), t("mcp.loopback")],
          [t("mcp.authentication"), t(server.authentication === "none" ? "mcp.noAuthentication" : "mcp.bearerToken")],
        ].map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd>{value}</dd></div>)}
      </dl>
      <div className="grid gap-1 text-xs">
        <p className="text-muted-foreground">{t("mcp.clientConfig")}</p>
        <p className="flex items-center gap-1 font-mono">{CLIENT_COMMAND}<CopyButton value={CLIENT_COMMAND} label={t("mcp.copyCommand")} /></p>
        <p className="text-pretty text-muted-foreground">{t("mcp.securityHint")}</p>
      </div>
    </div>
  );
}
