import { type App, Modal, Notice, Setting } from "obsidian";
import { connection, type Connection, Journal } from "./store";

export function conflictSetting(container: HTMLElement, app: App, target: Connection,
  recovery: (path: string) => Promise<void>) {
  new Setting(container).setName("Note conflicts")
    .setDesc("Review conflicts reported on this device for " + target.name + ".")
    .addButton(b => b.setButtonText("Review").onClick(() => {
      const modal = new Modal(app);
      const content = modal.contentEl;
      const journal = new Journal(target);
      modal.setTitle("Note conflicts for " + target.name);

      function current() {
        if (connection(app)?.generation === target.generation) return true;
        modal.close();
        new Notice("Connection changed. Reopen sync settings.");
        return false;
      }

      function local(path: string) {
        const file = app.vault.getFileByPath(path);
        return file?.path === path ? file : null;
      }

      function note(label: string, path: string, publishedFirst = false) {
        const row = new Setting(content).setName(label + " · " + path);
        if (local(path)) {
          row.addButton(b => b.setButtonText("Open").onClick(async () => {
            try {
              if (!current()) return;
              const file = local(path);
              if (!file) return await render();
              await app.workspace.getLeaf("tab").openFile(file);
              modal.close();
            } catch { new Notice("Could not open this file. Check its location or inspect recovery versions."); }
          }));
        } else {
          row.setDesc(publishedFirst
            ? "Not found locally. Placement may still be pending, or the copy may have moved or been deleted. Check main and Sync now."
            : "No local file found at this exact path.");
        }
        row.addButton(b => b.setButtonText("Recovery versions").onClick(() => {
          if (current()) return recovery(path);
        }));
      }

      async function render() {
        try {
          const reports = await journal.listConflicts();
          if (!current()) return;
          content.empty();
          content.createEl("p", { text: reports.length
            ? "Open shows the current file at each path. Marking a report reviewed removes only the report. Files and recovery versions stay unchanged."
            : "No conflicts awaiting review on this device." });
          for (const report of reports) {
            content.createEl("hr");
            note("Original", report.path);
            if (report.publishedFirst) content.createEl("p", { text: "The copy was published on GitHub before local placement." });
            note("Copy", report.copy, report.publishedFirst);
            new Setting(content).addButton(b => b.setButtonText("Mark reviewed").onClick(async () => {
              try {
                if (!current()) return;
                await journal.markReviewed(report);
                await render();
              } catch { new Notice("Could not mark this report reviewed. Try again."); }
            }));
          }
        } catch { new Notice("Could not load conflict reports. Check device storage."); }
      }

      modal.open();
      return render();
    }));
}
