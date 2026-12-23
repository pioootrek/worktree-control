import type { Project } from "@/shared/contracts";
import type { ConfigurationRequest } from "@/shared/contracts/configuration-operations";

export type ProjectLaunchUpdate = Pick<Project, "tlsMode" | "tlsKeyPath" | "tlsCertPath" | "tlsCaPath" | "executable" | "args">;

/** The caller holds lifecycle coordination and admission through the synchronous commit. */
export interface ConfigurationStore {
  readConfiguration(request: ConfigurationRequest): unknown;
  writeConfiguration(request: ConfigurationRequest, actor: string, commit: () => void, launch?: ProjectLaunchUpdate): unknown;
}

/** Only fixed domain reasons may cross the operation boundary. */
export class ConfigurationRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly code: "conflict" | "invalid_request" | "not_found" = "conflict",
  ) {
    super(reason);
    this.name = "ConfigurationRefusal";
  }
}
