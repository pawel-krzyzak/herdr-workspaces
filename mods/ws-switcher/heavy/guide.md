## Heavy commands: herdr-ws-heavy

Several agents share this computer. Run tests, builds, bundlers and image builds through `herdr-ws-heavy -- <command>` (in Claude a hook does it for the usual ones: `npm test`, `jest`, `make`, `cargo build`, `docker build`…). It waits for a free slot and gives the command a memory cap; "killed: over the … memory cap" means run less at once (fewer test workers, `-j2`), not that the code is wrong.

- Before you start helper agents or heavy work, run `herdr-ws-heavy status`. In `light` mode the person needs the computer for other work: at most 1 helper agent, builds with `-j2`, tests with `--maxWorkers=2` (or the runner's equivalent), one heavy command at a time. In `full` mode, at most 2 helper agents.
- The mode is the person's: never run `herdr-ws-heavy mode`.
