# Unreal Build View

Unreal Build View is a Windows plugin for [Orca](https://www.onorca.dev/) that shows local Unreal Engine 5.8 activity and manages a build queue for [Fractured Consciousness](https://github.com/caranicas/FracturedConsciousness) worktrees. Click an installation to see its workspace, current build or test step, elapsed time, and compiler progress when available.

![Unreal Build View showing three installations, an active Editor build, four waiting workspaces, and a recent result](docs/screenshots/dashboard.png)

*The screenshots use fictional workspaces, build data, paths, and drive capacity.*

## Install

Use Orca 1.4.246 or later on a Windows host with Unreal Engine 5.8 installed. In a terminal on that host, run:

```powershell
orca plugin install caranicas/orca-unreal-build-view --json
```

Orca will show the plugin's permissions and give you an approval command. Review those permissions before approving. The plugin uses a trusted worker to read local Unreal processes and logs, run build scripts, and manage engine copies you create or register.

Open **Unreal Build View** by clicking its stacked-blocks icon in the toolbar above Orca’s right sidebar.

## Set up the installations

1. Open **Setup**. Review the Unreal installations and the free and total space on each drive.
2. Select a source engine by entering the path of an existing Unreal Engine 5.8 install. You can use your normal Epic Games install.
3. Choose the default folder for future copies, such as `D:\Unreal Engines`, and select **Save setup**. **Add installation** becomes available and **Setup** changes to **Edit setup**.
4. Open **Add installation**. Confirm the proposed destination or choose another folder. The dialog shows the current free space, the estimated 30 GiB copy size, and estimated free space after the copy.

![Installation setup showing existing UE 5.8 copies, drive capacity, the source engine and the default destination](docs/screenshots/setup.png)

![Add installation dialog showing the source engine, destination folder and a before-and-after space estimate](docs/screenshots/add-installation.png)

Managed copies have their own Unreal paths and keep the engine’s native locks. Keep Orca open while a copy or removal is running. To remove a managed copy, select its tile while it is idle, choose **Remove installation**, and confirm the path. If Setup finds a pre-existing copy at the supported secondary path, you can explicitly register it for management there. Saving a new default folder applies to future copies.

## Queue builds

1. Enter the absolute path to a Fractured worktree. Select **Run automation after build** if you want the project’s automation suite to follow the Editor build.
2. Select **Queue Editor build**. On a new profile the queue starts paused. Use **Resume queue** to dispatch jobs.
3. Drag a grip to reorder waiting jobs. The sort button switches from **Manual order** to **Shortest first**, then alternates between shortest and longest. A focused grip also supports Up, Down, Home, and End.
4. Select an installation tile to follow the current job. Open results below the queue to see completed build and test steps and their log paths.

Estimates use at least three successful jobs with comparable build and automation steps. They describe execution time once a worker is free. Jobs without estimates stay at the bottom of either duration sort. A second installation gives a build another engine path, while jobs still share the host’s CPU, memory, and storage.

The plugin can also show builds launched outside the queue. Progress appears when it can match Unreal’s build log to a live process and workspace. Use the plugin queue for reordering, test checklists, and retained results.

## Development

Run these from the repository folder. The tests exercise queue ordering, progress attribution, and copy/removal using temporary fixtures.

```powershell
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin install . --json
```

[MIT License](LICENSE)
