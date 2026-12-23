# Application modules

`ControlService` constructs one `ProjectLifecycle` and shares it with runtime,
configuration and verification. Reuse that instance in additional use cases.
Profile selection never restarts a server. Runtime operations own the process
changes and capacity checks. The finite-job manager owns queue execution and
shutdown.

Import another module through its `index.ts`. Keep helpers private to their
module and test them nearby. See [module development](../../../docs/module-development.md)
for focused commands and the remaining facade responsibilities.
