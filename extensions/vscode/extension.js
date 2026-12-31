const vscode = require("vscode");
const { spawn } = require("child_process");
const path = require("path");

function getConfig() {
  const cfg = vscode.workspace.getConfiguration("kova");
  return {
    binaryPath: cfg.get("binaryPath", "kova") || "kova",
    provider: cfg.get("provider", "openai-api") || "openai-api",
    model: cfg.get("model", "") || "",
    permissionMode: cfg.get("permissionMode", "plan") || "plan",
  };
}

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  const active = vscode.window.activeTextEditor;
  if (active) {
    return path.dirname(active.document.uri.fsPath);
  }
  return process.cwd();
}

function runKova(args, cwd, outputChannel, title) {
  const { binaryPath } = getConfig();
  outputChannel.show(true);
  outputChannel.appendLine(`\n=== ${title} ===`);
  outputChannel.appendLine(`> ${binaryPath} ${args.join(" ")}`);

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `KOVA: ${title}`,
      cancellable: true,
    },
    (progress, token) =>
      new Promise((resolve) => {
        const proc = spawn(binaryPath, args, {
          cwd,
          env: process.env,
        });

        token.onCancellationRequested(() => {
          proc.kill("SIGTERM");
          outputChannel.appendLine("\n[cancelled]");
        });

        let stdoutBuf = "";
        proc.stdout.on("data", (chunk) => {
          stdoutBuf += chunk.toString();
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() || "";
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.type === "tool" && ev.summary) {
                outputChannel.appendLine(`[tool] ${ev.summary}`);
              } else if (ev.type === "final" && typeof ev.text === "string") {
                outputChannel.appendLine(ev.text);
              } else if (ev.type === "error" && ev.error) {
                outputChannel.appendLine(`[error] ${ev.error}`);
              } else if (typeof ev.text === "string" && ev.text.trim()) {
                outputChannel.appendLine(ev.text);
              } else {
                outputChannel.appendLine(line);
              }
            } catch {
              outputChannel.appendLine(line);
            }
          }
        });

        proc.stderr.on("data", (chunk) => {
          outputChannel.append(chunk.toString());
        });

        proc.on("error", (err) => {
          outputChannel.appendLine(`[spawn error] ${err.message}`);
          vscode.window.showErrorMessage(`KOVA failed to start '${binaryPath}': ${err.message}`);
          resolve();
        });

        proc.on("close", (code) => {
          if (stdoutBuf.trim()) {
            outputChannel.appendLine(stdoutBuf.trim());
          }
          outputChannel.appendLine(`[exit ${code}]`);
          progress.report({ increment: 100 });
          resolve();
        });
      })
  );
}

function buildRunArgs(prompt, cwd) {
  const { provider, model, permissionMode } = getConfig();
  const args = [
    "run",
    "--cwd",
    cwd,
    "--provider",
    provider,
    "--permission-mode",
    permissionMode,
    "--json",
  ];
  if (model) {
    args.push("--model", model);
  }
  args.push(prompt);
  return args;
}

function activate(context) {
  const outputChannel = vscode.window.createOutputChannel("KOVA");

  context.subscriptions.push(
    vscode.commands.registerCommand("kova.runTask", async () => {
      const prompt = await vscode.window.showInputBox({
        prompt: "Enter a task for KOVA",
        placeHolder: "e.g. Explain this repository or fix failing tests",
      });
      if (!prompt) return;
      const cwd = getWorkspaceRoot();
      await runKova(buildRunArgs(prompt, cwd), cwd, outputChannel, "Run Task");
    }),

    vscode.commands.registerCommand("kova.askActiveFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("Open a file first.");
        return;
      }
      const prompt = await vscode.window.showInputBox({
        prompt: `Ask KOVA about ${path.basename(editor.document.fileName)}`,
        placeHolder: "e.g. Review this file for bugs and edge cases",
      });
      if (!prompt) return;
      const cwd = getWorkspaceRoot();
      const rel = path.relative(cwd, editor.document.uri.fsPath);
      await runKova(
        buildRunArgs(`File: ${rel}\n\n${prompt}`, cwd),
        cwd,
        outputChannel,
        `Ask ${path.basename(editor.document.fileName)}`
      );
    }),

    vscode.commands.registerCommand("kova.reviewSelection", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        vscode.window.showInformationMessage("Select code first.");
        return;
      }
      const cwd = getWorkspaceRoot();
      const rel = path.relative(cwd, editor.document.uri.fsPath);
      const selected = editor.document.getText(editor.selection);
      const prompt = `Review the following code snippet from ${rel} for bugs, edge cases, and improvements:\n\n\`\`\`\n${selected}\n\`\`\``;
      await runKova(buildRunArgs(prompt, cwd), cwd, outputChannel, "Review Selection");
    }),

    vscode.commands.registerCommand("kova.doctor", async () => {
      const cwd = getWorkspaceRoot();
      await runKova(["doctor", "--cwd", cwd, "--json"], cwd, outputChannel, "Doctor");
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
