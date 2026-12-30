# Unreal Build View

Unreal Build View is an Orca plugin for Windows. It monitors local Unreal Engine activity and queues Editor builds and automation for Unreal projects. Select an engine to see its workspace, current step, elapsed time, and any build progress Unreal reports.

![Unreal Build View showing three installations, an active Editor build, and a queue of example workspaces](docs/screenshots/dashboard.png)

*The screenshots use fictional workspaces, build data, paths, and drive capacity.*

## Install

Use Orca 1.4.246 or later on a Windows host with Unreal Engine installed. For C++ builds, install the toolchain required by your Unreal project.

```powershell
orca plugin install caranicas/orca-unreal-build-view --json
```

Orca will show the permissions and give you an approval command. The trusted worker reads local processes and logs, runs build jobs, and manages engine copies you create or register. Open **Unreal Build View** using the stacked-blocks icon above Orca’s right sidebar.

## Set up installations

1. Open **Setup** to review existing installations and drive capacity.
2. Choose a detected engine or enter its installation path as the source. Set a default folder for future copies, such as `D:\Unreal Engines`. Save setup to enable **Add installation**.
3. To add a copy, check the destination and space estimate in **Add installation**, then select **Copy installation**.

![Setup showing existing installations, drive capacity, and the source and destination fields](docs/screenshots/setup.png)

![Add installation showing the source, destination, and free space before and after the copy](docs/screenshots/add-installation.png)

Keep Orca open during copies or removals. To remove an idle managed copy, select its tile, choose **Remove installation**, and confirm the path. Saving a different default folder applies to future copies. Another engine path enables a separate native build lock, while both builds still share the host’s CPU, memory, and storage.

## Queue builds

Build View reads `EngineAssociation` from the chosen `.uproject` before dispatch. A project that names `5.9` waits for an available 5.9 installation or copy. The build and automation use the same engine, including when you use project scripts. Projects with an empty or missing association can use any ready engine.

1. Enter the absolute path to a project’s `.uproject` file or a folder containing one. For a folder with several projects, enter the exact descriptor path.
2. Select **Queue Editor build**. The plugin builds a Development Editor target with UnrealBuildTool, using the standard engine batch script and native locks. It detects standard Editor targets and uses the prebuilt Editor target for content-only projects. For a custom target, expand **Advanced build options** and enter its name.
3. Optionally enable automation and enter a test name, prefix, or `Group:Name`. The runner retains Unreal’s report and flags failures, incomplete runs, and empty results.
4. Use **Resume queue** if it is paused. Drag a waiting item by its grip to reorder it. The sort button switches from **Manual order** to **Shortest first**, then alternates shortest and longest. A focused grip supports Up, Down, Home, and End.

### Busy drives

Two heavy jobs on one spinning disk slow each other far more than twice. Before starting a job, the queue finds the physical disk that holds its project and the one that holds the engine, following junctions. If either disk has been at least 85% busy for most of the last 15 seconds, the job waits and its row shows **Waiting for D:**. A job the queue has just started also counts for 30 seconds, so a second build on the same disk does not start before the first one shows up in the counters. Jobs on other disks can start meanwhile.

Select ▶ on a waiting row to start it anyway. When the load comes from outside the queue, such as an open Editor, a checkout or a backup, a job starts after 20 minutes of waiting. When it comes from the queue's own build on that disk, the job waits for that build to finish.

Duration estimates use comparable successful jobs with the same workspace, target, build kind, and test selection. Jobs without enough history stay last in either sort. Builds launched outside the plugin can show progress when the worker can match an Unreal log to a live workspace and process.

### Optional project scripts

If you have a custom build workflow, enable **Use this project’s PowerShell build and test scripts** under **Advanced build options**. The project must provide `Tools/Build.ps1` accepting `-UnrealRoot`. If automation is enabled, `Tools/Test.ps1` must also accept `-UnrealRoot`, `-Port`, and `-ReportDirectory`. Scripts should raise a terminating error on failure or return a nonzero exit code. Only use scripts from worktrees you trust.

## Development

```powershell
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin install . --json
```

[MIT License](LICENSE)
