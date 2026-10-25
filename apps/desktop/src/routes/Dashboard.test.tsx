import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import basePackJson from "../../src-tauri/resources/packs/default-pack.json";
import * as vaultApi from "../api/vaultApi";
import type { FormPack } from "../domain/formModel";
import { Dashboard } from "./Dashboard";
import { INACTIVITY_LOCK_MS } from "./lockPolicy";

vi.mock("../api/vaultApi", () => ({
  getVaultStatus: vi.fn(),
  createVault: vi.fn(),
  unlockVault: vi.fn(),
  lockVault: vi.fn(),
  changeVaultPassword: vi.fn(),
  saveVaultSnapshot: vi.fn(),
  loadVaultSnapshot: vi.fn(),
  stashDraft: vi.fn(),
  takeDraft: vi.fn(),
  discardDraft: vi.fn(),
  // loadDefaultPack falls back to the static bundled pack when this mock
  // yields no JSON string — tests always run against the shipped pack.
  readDefaultPack: vi.fn(),
  // Attachment commands — sweep runs silently; not asserted in Dashboard tests.
  addAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
  sweepOrphanedAttachments: vi.fn().mockResolvedValue(0),
  // Backup commands — not asserted in Dashboard tests.
  createBackup: vi.fn(),
  restoreBackup: vi.fn(),
  finalizeRestore: vi.fn(),
  // Vault location — Settings reads the directory; relocation is user-driven.
  setVaultLocation: vi.fn(),
  // The chosen folder is pre-flighted before the confirmation appears; a plain
  // vi.fn() resolves undefined, i.e. "usable".
  checkVaultLocation: vi.fn(),
  relocateVault: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

// Lets one test simulate an unexpected (non-refusal) failure inside the load.
const rebaseFault = vi.hoisted(() => ({ enabled: false }));
vi.mock("../domain/packRebase", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../domain/packRebase")>();
  return {
    ...actual,
    rebaseCustomPack: (...args: Parameters<typeof actual.rebaseCustomPack>) => {
      if (rebaseFault.enabled) throw new TypeError("simulated runtime failure");
      return actual.rebaseCustomPack(...args);
    },
  };
});

const mocked = vi.mocked(vaultApi);

const SECTION_KEY = "digital-executors";

function emptyDraftResponse() {
  return { draft: null, corrupt: false, staleGeneration: false, stashedAt: null };
}

function draftPayloadFor(name: string): vaultApi.DraftPayload {
  return {
    draftFormat: 1,
    savedAt: "2026-06-11T09:30:00Z",
    sections: [
      {
        sectionKey: SECTION_KEY,
        values: {
          sectionKey: SECTION_KEY,
          records: [
            {
              id: "draft-record-1",
              groupKey: "executor",
              schemaVersion: 1,
              values: { executorName: name },
            },
          ],
          archivedAnswers: [],
        },
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocked.loadVaultSnapshot.mockRejectedValue("NotFound");
  mocked.takeDraft.mockResolvedValue(emptyDraftResponse());
  mocked.discardDraft.mockResolvedValue(undefined);
  mocked.stashDraft.mockResolvedValue(undefined);
  mocked.lockVault.mockResolvedValue({ unlocked: false, vaultExists: true, vaultDir: "C:\\Users\\test\\AppData\\Roaming\\LifeScribe", vaultDirAvailable: true });
  mocked.getVaultStatus.mockResolvedValue({ unlocked: true, vaultExists: true, vaultDir: "C:\\Users\\test\\AppData\\Roaming\\LifeScribe", vaultDirAvailable: true });
  mocked.saveVaultSnapshot.mockResolvedValue({ generation: 1 });
  mocked.finalizeRestore.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

function renderDashboard() {
  const onLocked = vi.fn();
  const utils = render(<Dashboard ownerNameHint="Dana" onLocked={onLocked} />);
  return { onLocked, ...utils };
}

function sidebarSectionButton() {
  return screen.getByRole("button", { name: /^Digital Executors/ });
}

describe("Dashboard branded phase states", () => {
  it("shows the loading logo while the snapshot is pending", () => {
    mocked.loadVaultSnapshot.mockReturnValue(new Promise(() => undefined));
    renderDashboard();

    expect(screen.getByRole("img", { name: "LifeScribe Vault" })).toHaveClass(
      "brand-logo--loading",
    );
  });

  it("shows the panel logo when the snapshot cannot be loaded", async () => {
    mocked.loadVaultSnapshot.mockRejectedValue("Unreadable");
    renderDashboard();

    expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "LifeScribe Vault" })).toHaveClass(
      "brand-logo--panel",
    );
  });

  it("shows the panel logo when a newer app wrote the vault", async () => {
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: {
        values: {
          [SECTION_KEY]: {
            sectionKey: SECTION_KEY,
            records: [
              {
                id: "newer-record",
                groupKey: "executor",
                schemaVersion: 999,
                values: {},
              },
            ],
            archivedAnswers: [],
          },
        },
      },
      generation: 1,
      recovered: false,
    });
    renderDashboard();

    expect(await screen.findByText("This vault needs a newer app")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "LifeScribe Vault" })).toHaveClass(
      "brand-logo--panel",
    );
  });

  it("blocks a future snapshot format before loading a form pack", async () => {
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { snapshotFormat: 2, futurePayload: { mustSurvive: true } },
      generation: 1,
      recovered: false,
    });

    renderDashboard();

    expect(
      await screen.findByText("Snapshot format 2 requires a newer version of LifeScribe Vault."),
    ).toBeInTheDocument();
    expect(mocked.readDefaultPack).not.toHaveBeenCalled();
  });

  it("blocks a future form schema even when it has no future-stamped records", async () => {
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { snapshotFormat: 1, schemaVersion: 99, values: {} },
      generation: 1,
      recovered: false,
    });

    renderDashboard();

    expect(await screen.findByText(/uses form schema 99/)).toBeInTheDocument();
    expect(mocked.finalizeRestore).not.toHaveBeenCalled();
  });

  it("rebases saved form edits onto newly bundled fields", async () => {
    const oldBase = structuredClone(basePackJson) as FormPack;
    const custom = structuredClone(oldBase);
    const customName = custom.sections
      .find((section) => section.sectionKey === SECTION_KEY)!
      .groups[0].fields.find((field) => field.systemKey === "executorName")!;
    customName.label = "Executor legal name";
    const newBase = structuredClone(oldBase);
    newBase.packVersion = "1.1.0";
    newBase.sections.find((section) => section.sectionKey === SECTION_KEY)!.groups[0].fields.push({
      systemKey: "executorFutureNote",
      label: "New bundled note",
      type: "text",
      required: false,
      protected: false,
      order: 99,
    });
    mocked.readDefaultPack.mockResolvedValue(JSON.stringify(newBase));
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { customPack: custom, customPackBase: oldBase },
      generation: 1,
      recovered: false,
    });

    renderDashboard();
    await screen.findByText("Welcome, Dana");
    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    await user.click(screen.getByRole("button", { name: "Add Executor" }));

    expect(screen.getByLabelText("Executor legal name")).toBeInTheDocument();
    expect(screen.getByLabelText("New bundled note")).toBeInTheDocument();
  });

  describe("on a WebView without structuredClone (Safari < 15.4, macOS 11)", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function customVaultSnapshot() {
      // Built with JSON, before the global is removed.
      const oldBase = JSON.parse(JSON.stringify(basePackJson)) as FormPack;
      const custom = JSON.parse(JSON.stringify(oldBase)) as FormPack;
      custom.sections.find((section) => section.sectionKey === SECTION_KEY)!.groups[0].fields.find(
        (field) => field.systemKey === "executorName",
      )!.label = "Executor legal name";
      return { customPack: custom, customPackBase: oldBase };
    }

    it("opens a vault that already holds a saved custom form", async () => {
      const snapshot = customVaultSnapshot();
      vi.stubGlobal("structuredClone", undefined);
      mocked.loadVaultSnapshot.mockResolvedValue({ snapshot, generation: 3, recovered: false });

      renderDashboard();

      expect(await screen.findByText("Welcome, Dana")).toBeInTheDocument();
      expect(screen.queryByText("This vault needs a newer app")).not.toBeInTheDocument();
    });

    it("saves a form edit and reloads it from the stored custom form", async () => {
      vi.stubGlobal("structuredClone", undefined);
      const savedSnapshots: unknown[] = [];
      mocked.saveVaultSnapshot.mockImplementation(async (snapshot) => {
        savedSnapshots.push(snapshot);
        return { generation: 2 };
      });
      mocked.loadVaultSnapshot.mockImplementation(async () =>
        savedSnapshots.length > 0
          ? { snapshot: savedSnapshots[savedSnapshots.length - 1] as never, generation: 2, recovered: false }
          : Promise.reject("NotFound"),
      );

      localStorage.setItem("lifescribe.packEditorEnabled", "true");
      try {
        renderDashboard();
        await screen.findByText("Welcome, Dana");
        const user = userEvent.setup();
        await user.click(sidebarSectionButton());
        await user.click(await screen.findByRole("button", { name: "Edit this form" }));
        await user.click(screen.getByRole("button", { name: "Edit field Full name" }));
        const labelInput = screen.getByLabelText("Label");
        await user.clear(labelInput);
        await user.type(labelInput, "Legal full name");
        await user.click(screen.getByRole("button", { name: "Save form changes" }));

        await vi.waitFor(() => expect(savedSnapshots.length).toBeGreaterThan(0));
        // The post-save reload rebases the stored custom form onto the bundled pack.
        await vi.waitFor(() => expect(mocked.loadVaultSnapshot.mock.calls.length).toBeGreaterThan(1));
        await vi.waitFor(() => expect(screen.queryByText("Opening your vault…")).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: /^Digital Executors/ })).toBeInTheDocument();
        expect(screen.queryByText("This vault needs a newer app")).not.toBeInTheDocument();
        expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
      } finally {
        localStorage.clear();
      }
    });
  });

  it("reports an unexpected form-load failure as an error, not 'needs a newer app'", async () => {
    rebaseFault.enabled = true;
    const pack = JSON.parse(JSON.stringify(basePackJson));
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { customPack: pack, customPackBase: pack },
      generation: 1,
      recovered: false,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    renderDashboard();

    expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
    expect(screen.queryByText("This vault needs a newer app")).not.toBeInTheDocument();
    logged.mockRestore();
    rebaseFault.enabled = false;
  });

  it("blocks a saved custom form whose minimum app version is newer", async () => {
    const custom = structuredClone(basePackJson) as FormPack;
    custom.minAppVersion = "99.0.0";
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { customPack: custom },
      generation: 1,
      recovered: false,
    });

    renderDashboard();

    expect(await screen.findByText(/requires LifeScribe Vault 99\.0\.0/)).toBeInTheDocument();
  });

  it("archives an incompatible value using retype migration provenance during the real load pipeline", async () => {
    const upgradedPack = structuredClone(basePackJson) as FormPack;
    const executors = upgradedPack.sections.find((section) => section.sectionKey === SECTION_KEY)!;
    const relationship = executors.groups
      .flatMap((group) => group.fields)
      .find((field) => field.systemKey === "executorRelationship")!;
    relationship.type = "date";
    delete relationship.options;
    upgradedPack.schemaVersion = 2;
    upgradedPack.migrations = [
      ...upgradedPack.migrations,
      {
        fromVersion: 1,
        operations: [
          {
            op: "retypeField",
            sectionKey: SECTION_KEY,
            systemKey: "executorRelationship",
            toType: "date",
          },
        ],
      },
    ];
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: {
        customPack: upgradedPack,
        values: {
          [SECTION_KEY]: {
            sectionKey: SECTION_KEY,
            records: [
              {
                id: "executor-1",
                groupKey: "executor",
                schemaVersion: 1,
                values: {
                  executorName: "Dana Estate",
                  executorRole: "primary",
                  executorRelationship: "Sibling",
                },
              },
            ],
            archivedAnswers: [],
          },
        },
      },
      generation: 1,
      recovered: false,
    });

    renderDashboard();
    await screen.findByText("Welcome, Dana");
    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    await user.click(screen.getByRole("button", { name: "Expand Dana Estate" }));

    expect(screen.getByLabelText("Relationship")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Archived data (1)" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Archived data (1)" }));
    expect(screen.getByText("Sibling")).toBeInTheDocument();
  });
});

async function openSectionAndTypeName(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(sidebarSectionButton());
  await user.click(screen.getByRole("button", { name: "Add Executor" }));
  await user.type(screen.getByLabelText("Full name"), name);
  await user.selectOptions(screen.getByLabelText("Role"), "primary");
}

describe("Dashboard checklist and saving", () => {
  it("shows the primary add action above the record panel and save only inside an expanded record", async () => {
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: {
        values: {
          [SECTION_KEY]: {
            sectionKey: SECTION_KEY,
            records: [
              {
                id: "executor-1",
                groupKey: "executor",
                schemaVersion: 1,
                values: { executorName: "Dana Estate", executorRole: "primary" },
              },
            ],
            archivedAnswers: [],
          },
        },
      },
      generation: 1,
      recovered: false,
    });
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(sidebarSectionButton());

    const add = screen.getByRole("button", { name: "Add Executor" });
    const panel = document.querySelector<HTMLElement>(".record-list__panel");
    expect(add).toHaveClass("button", "button--primary");
    expect(panel).not.toBeNull();
    expect(add.compareDocumentPosition(panel!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    const expand = screen.getByRole("button", { name: "Expand Dana Estate" });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    await user.click(expand);

    expect(screen.getByRole("button", { name: "Collapse Dana Estate" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const editor = screen.getByLabelText("Full name").closest(".record-list__editor");
    expect(editor).not.toBeNull();
    expect(within(editor as HTMLElement).getByRole("button", { name: "Save" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Collapse Dana Estate" }));
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("reflects saved data only: transient edits never move the badge, a save does", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    // Fresh vault: section not started, 0% readiness.
    expect(within(sidebarSectionButton()).getByText("Not started")).toBeInTheDocument();
    expect(screen.getAllByText("0%").length).toBeGreaterThan(0);

    const user = userEvent.setup();
    await openSectionAndTypeName(user, "Dana Estate");

    // Transient edit: badge and percentage unchanged.
    expect(within(sidebarSectionButton()).getByText("Not started")).toBeInTheDocument();
    expect(screen.getAllByText("0%").length).toBeGreaterThan(0);
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save" }));

    // Saved: checklist status updates, but a save alone never counts as
    // ready — readiness is a decision, not a field count.
    expect(mocked.saveVaultSnapshot).toHaveBeenCalledTimes(1);
    const [snapshot, baseGeneration] = mocked.saveVaultSnapshot.mock.calls[0];
    expect(baseGeneration).toBe(0);
    const values = snapshot.values as Record<string, { records: Array<{ values: Record<string, string> }> }>;
    expect(values[SECTION_KEY].records[0].values.executorName).toBe("Dana Estate");
    expect(await within(sidebarSectionButton()).findByText("Started")).toBeInTheDocument();
    expect(screen.getAllByText("0%").length).toBeGreaterThan(0);

    // The user's own "Mark as complete" decision is what moves it to ready.
    await user.click(screen.getByRole("button", { name: "Mark as complete" }));
    expect(await within(sidebarSectionButton()).findByText("Complete")).toBeInTheDocument();
    // 1 of the pack's 10 sections ready -> 10% overall readiness.
    expect(screen.getAllByText("10%").length).toBeGreaterThan(0);

    // Marking complete already counts as a review, so a freshly-completed
    // section has nothing left to confirm — the button would be a no-op.
    // Still on the section page from the click above; no navigation needed.
    expect(screen.queryByRole("button", { name: "Mark as reviewed" })).not.toBeInTheDocument();
  });

  it("places Mark as complete above the record form, not below it", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await openSectionAndTypeName(user, "Dana Estate");
    await user.click(screen.getByRole("button", { name: "Save" }));

    const markComplete = await screen.findByRole("button", { name: "Mark as complete" });
    const form = document.querySelector(".section-page__form");
    expect(form).not.toBeNull();
    // DOCUMENT_POSITION_FOLLOWING on the form means markComplete comes first.
    expect(markComplete.compareDocumentPosition(form!) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
      0,
    );
  });

  it("offers Mark as reviewed only once a completed section goes stale, and refreshes it back to Complete", async () => {
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: {
        values: {
          [SECTION_KEY]: {
            sectionKey: SECTION_KEY,
            records: [
              {
                id: "executor-1",
                groupKey: "executor",
                schemaVersion: 1,
                values: { executorName: "Dana Estate", executorRole: "primary" },
              },
            ],
            archivedAnswers: [],
          },
        },
        sectionMeta: {
          [SECTION_KEY]: { completed: true, lastReviewedAt: "2015-01-01T00:00:00Z" },
        },
      },
      generation: 1,
      recovered: false,
    });
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    // Long overdue: shows as stale, and the reviewed control is offered.
    expect(within(sidebarSectionButton()).getByText("Review due")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    expect(screen.queryByRole("button", { name: "Mark as complete" })).not.toBeInTheDocument();
    const reviewButton = screen.getByRole("button", { name: "Mark as reviewed" });

    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 2 });
    await user.click(reviewButton);

    expect(mocked.saveVaultSnapshot).toHaveBeenCalledTimes(1);
    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    const meta = (snapshot.sectionMeta as Record<string, { lastReviewedAt?: string }>)[SECTION_KEY];
    expect(new Date(meta.lastReviewedAt!).getFullYear()).toBeGreaterThan(2020);

    // Fresh again: the badge flips back and the button disappears.
    expect(await within(sidebarSectionButton()).findByText("Complete")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mark as reviewed" })).not.toBeInTheDocument();
  });

  it("blocks a save with missing required fields and shows errors inline, not as a top list", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    await user.click(screen.getByRole("button", { name: "Add Executor" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(mocked.saveVaultSnapshot).not.toHaveBeenCalled();
    // The error appears inline under its field, not in the old top-of-form list.
    expect(screen.getByText("Full name is required.")).toBeInTheDocument();
    expect(screen.queryByText("A few required details are missing:")).not.toBeInTheDocument();
  });

  it("clears an inline required error as soon as the field is filled in", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    await user.click(screen.getByRole("button", { name: "Add Executor" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText("Full name is required.")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Full name"), "Robert Ramin");
    expect(screen.queryByText("Full name is required.")).not.toBeInTheDocument();
  });
});

describe("Dashboard N/A flow", () => {
  it("marks a section complete via N/A (with confirm) and back to incomplete on unmark", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    await user.click(screen.getByRole("button", { name: "Doesn't apply to me" }));

    // One inline confirmation before anything changes.
    expect(screen.getByText("This section will count as complete.")).toBeInTheDocument();
    expect(mocked.saveVaultSnapshot).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect(mocked.saveVaultSnapshot).toHaveBeenCalledTimes(1);
    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    expect(
      (snapshot.sectionMeta as Record<string, { na?: boolean }>)[SECTION_KEY].na,
    ).toBe(true);
    expect(await within(sidebarSectionButton()).findByText("Doesn't apply")).toBeInTheDocument();
    // 1 of 10 sections ready (via N/A) -> 10% overall readiness.
    expect(screen.getAllByText("10%").length).toBeGreaterThan(0);

    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 2 });
    await user.click(screen.getByRole("button", { name: "It applies to me after all" }));
    expect(await within(sidebarSectionButton()).findByText("Not started")).toBeInTheDocument();
    expect(screen.getAllByText("0%").length).toBeGreaterThan(0);
  });

  it("hides Doesn't apply to me once a section has saved data", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(sidebarSectionButton());
    expect(screen.getByRole("button", { name: "Doesn't apply to me" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add Executor" }));
    await user.type(screen.getByLabelText("Full name"), "Dana Estate");
    await user.selectOptions(screen.getByLabelText("Role"), "primary");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await within(sidebarSectionButton()).findByText("Started");
    // Real data now exists — N/A no longer makes sense for this section.
    expect(screen.queryByRole("button", { name: "Doesn't apply to me" })).not.toBeInTheDocument();
  });
});

describe("Dashboard draft restore", () => {
  it("offers a stashed draft on a fresh unlock and restores it intact", async () => {
    mocked.takeDraft.mockResolvedValue({
      draft: draftPayloadFor("Dana Estate"),
      corrupt: false,
      staleGeneration: false,
      stashedAt: "2026-06-11T09:30:00Z",
    });
    renderDashboard();

    // Navigated to the draft's owning section with the banner shown.
    expect(
      await screen.findByText(/Unsaved changes from .* were restored\.?$/),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Digital Executors" })).toBeInTheDocument();
    // The draft record is present (collapsed summary row labeled by its
    // protected-field value).
    expect(screen.getByRole("button", { name: "Dana Estate" })).toBeInTheDocument();

    // Discard reverts to saved data and purges the stash.
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(mocked.discardDraft).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Dana Estate" })).not.toBeInTheDocument();
    expect(screen.queryByText(/were restored/)).not.toBeInTheDocument();
  });

  it("warns when the draft was stashed against an older vault generation", async () => {
    mocked.takeDraft.mockResolvedValue({
      draft: draftPayloadFor("Dana Estate"),
      corrupt: false,
      staleGeneration: true,
      stashedAt: "2026-06-11T09:30:00Z",
    });
    renderDashboard();

    expect(
      await screen.findByText(/the vault changed since this draft was set aside/i),
    ).toBeInTheDocument();
  });

  it("surfaces a corrupt stash as a notice and proceeds normally", async () => {
    mocked.takeDraft.mockResolvedValue({
      draft: null,
      corrupt: true,
      staleGeneration: false,
      stashedAt: null,
    });
    renderDashboard();

    expect(
      await screen.findByText(/draft from a previous session could not be recovered/i),
    ).toBeInTheDocument();
    // Unlock proceeded normally: the welcome state is rendered.
    expect(screen.getByText("Welcome, Dana")).toBeInTheDocument();
  });
});

describe("Dashboard recovered-save banner", () => {
  it("shows a persistent dismiss-only warning when the load recovered an older save", async () => {
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { profile: { ownerName: "Dana" } },
      generation: 4,
      recovered: true,
    });
    renderDashboard();

    const banner = await screen.findByText(/an earlier good save was recovered/i);
    expect(banner).toBeInTheDocument();
    expect(screen.getByText(/consider creating a backup now/i)).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/an earlier good save was recovered/i)).not.toBeInTheDocument();
  });
});

describe("Dashboard snapshot conflict", () => {
  it("shows the conflict banner and save-again issues a fresh load + CAS retry", async () => {
    mocked.saveVaultSnapshot.mockRejectedValueOnce("SnapshotConflict");
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await openSectionAndTypeName(user, "Dana Estate");
    await user.click(screen.getByRole("button", { name: "Save" }));

    // Edits stay in the form; the banner offers save-again / discard.
    expect(await screen.findByText(/The vault was updated since/)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Dana Estate")).toBeInTheDocument();

    // Save again: fresh load, then a new CAS attempt from that generation.
    mocked.loadVaultSnapshot.mockResolvedValue({
      snapshot: { profile: { ownerName: "Dana" } },
      generation: 5,
      recovered: false,
    });
    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 6 });
    await user.click(screen.getByRole("button", { name: "Save again" }));

    expect(mocked.loadVaultSnapshot).toHaveBeenCalledTimes(2); // mount + save-again
    const calls = mocked.saveVaultSnapshot.mock.calls;
    const lastCall = calls[calls.length - 1];
    expect(lastCall[1]).toBe(5);
    const values = lastCall[0].values as Record<string, { records: Array<{ values: Record<string, string> }> }>;
    expect(values[SECTION_KEY].records[0].values.executorName).toBe("Dana Estate");
    expect(screen.queryByText(/The vault was updated since/)).not.toBeInTheDocument();
    expect(await within(sidebarSectionButton()).findByText("Started")).toBeInTheDocument();
  });
});

describe("Dashboard Recovery Kit", () => {
  function kitSidebarButton() {
    return screen.getByRole("button", { name: /^Recovery Kit/ });
  }

  /** Expand the saved executor record if the section collapsed it. */
  async function expandRecord(user: ReturnType<typeof userEvent.setup>, summary: string) {
    if (!screen.queryByLabelText("Full name")) {
      await user.click(screen.getByRole("button", { name: summary }));
    }
  }

  async function saveExecutorAndKit(user: ReturnType<typeof userEvent.setup>) {
    await openSectionAndTypeName(user, "Dana Estate");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await within(sidebarSectionButton()).findByText("Started");

    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 2 });
    await user.click(kitSidebarButton());
    await user.click(screen.getByRole("button", { name: "Save Kit" }));
    expect(await screen.findByText(/Last updated /)).toBeInTheDocument();
  }

  it("saves kit meta via the snapshot path; a contributing edit flags stale and Save Kit clears it", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    const user = userEvent.setup();

    // A never-saved Kit carries no badge, even once it has content.
    await openSectionAndTypeName(user, "Dana Estate");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await within(sidebarSectionButton()).findByText("Started");
    expect(screen.queryByText("Kit out of date")).not.toBeInTheDocument();

    // Regenerate-on-view: the kit reflects saved values; commit it.
    await user.click(kitSidebarButton());
    expect(screen.getByText("Not saved yet")).toBeInTheDocument();
    expect(screen.getAllByText("Dana Estate").length).toBeGreaterThan(0);
    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 2 });
    await user.click(screen.getByRole("button", { name: "Save Kit" }));

    // The kitMeta staleness anchor went through the normal CAS save path.
    const saveCalls = mocked.saveVaultSnapshot.mock.calls;
    const kitSnapshot = saveCalls[saveCalls.length - 1][0] as {
      kitMeta?: { lastGeneratedAt: string; fingerprint: string };
    };
    expect(kitSnapshot.kitMeta?.fingerprint).toEqual(expect.any(String));
    expect(kitSnapshot.kitMeta?.lastGeneratedAt).toEqual(expect.any(String));
    expect(await screen.findByText(/Last updated /)).toBeInTheDocument();
    expect(screen.queryByText("Kit out of date")).not.toBeInTheDocument();

    // Editing a contributing (kit-mapped) field flags the Kit stale.
    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 3 });
    await user.click(sidebarSectionButton());
    await expandRecord(user, "Dana Estate");
    const nameInput = screen.getByLabelText("Full name");
    await user.clear(nameInput);
    await user.type(nameInput, "Dana Updated");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Kit out of date")).toBeInTheDocument();

    // The Kit page shows the stale banner; regenerating clears staleness.
    await user.click(kitSidebarButton());
    expect(
      screen.getByText(
        "Your vault data has changed since this Kit was last saved — this view reflects your latest data.",
      ),
    ).toBeInTheDocument();
    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 4 });
    await user.click(screen.getByRole("button", { name: "Save Kit" }));
    expect(screen.queryByText("Kit out of date")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/has changed since this Kit was last saved/),
    ).not.toBeInTheDocument();
  });

  it("editing a NON-contributing field does not flag the Kit stale", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    const user = userEvent.setup();
    await saveExecutorAndKit(user);

    // executorAddress is populated but not in the kit mapping.
    mocked.saveVaultSnapshot.mockResolvedValue({ generation: 3 });
    await user.click(sidebarSectionButton());
    await expandRecord(user, "Dana Estate");
    await user.type(screen.getByLabelText("Address"), "12 Elm Street");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.queryByText("Kit out of date")).not.toBeInTheDocument();
  });
});

describe("Form Editor sidebar toggle", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("hides Form Editor nav item when toggle is off (default)", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    expect(screen.queryByRole("button", { name: /form editor/i })).not.toBeInTheDocument();
  });

  it("persists toggle state to localStorage", async () => {
    const user = userEvent.setup();
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    const toggle = screen.getByRole("checkbox", { name: /form editor/i });
    await user.click(toggle);
    expect(localStorage.getItem("lifescribe.packEditorEnabled")).toBe("true");
    await user.click(toggle);
    expect(localStorage.getItem("lifescribe.packEditorEnabled")).toBe("false");
  });
});

describe("Inline form editor", () => {
  beforeEach(() => {
    localStorage.setItem("lifescribe.packEditorEnabled", "true");
  });

  afterEach(() => {
    localStorage.clear();
  });

  async function openSectionAndEnterEdit(user: ReturnType<typeof userEvent.setup>) {
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    await user.click(sidebarSectionButton());
    const editBtn = await screen.findByRole("button", { name: "Edit this form" });
    await user.click(editBtn);
  }

  it("shows 'Edit this form' on a section when Form Editor is enabled and enters editing state", async () => {
    const user = userEvent.setup();
    await openSectionAndEnterEdit(user);
    expect(screen.getByRole("button", { name: "Save form changes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done editing" })).toBeInTheDocument();
    // Fill-mode "Edit this form" is gone while editing
    expect(screen.queryByRole("button", { name: "Edit this form" })).not.toBeInTheDocument();
  });

  it("'Done editing' cancels and returns to fill view without saving", async () => {
    const user = userEvent.setup();
    await openSectionAndEnterEdit(user);
    await user.click(screen.getByRole("button", { name: "Done editing" }));
    expect(screen.queryByRole("button", { name: "Save form changes" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit this form" })).toBeInTheDocument();
    expect(mocked.saveVaultSnapshot).not.toHaveBeenCalled();
  });

  it("'Save form changes' persists the pack via saveVaultSnapshot with customPack set", async () => {
    const user = userEvent.setup();
    await openSectionAndEnterEdit(user);
    await user.click(screen.getByRole("button", { name: "Save form changes" }));
    expect(mocked.saveVaultSnapshot).toHaveBeenCalled();
    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    expect((snapshot as Record<string, unknown>).customPack).toBeDefined();
    expect((snapshot as Record<string, unknown>).customPackBase).toBeDefined();
  });

  it("turning the Form Editor toggle off mid-edit exits editing state", async () => {
    const user = userEvent.setup();
    await openSectionAndEnterEdit(user);
    const toggle = screen.getByRole("checkbox", { name: /form editor/i });
    await user.click(toggle);
    expect(screen.queryByRole("button", { name: "Save form changes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Done editing" })).not.toBeInTheDocument();
  });

  it("a saveVaultSnapshot failure keeps the user in editing state", async () => {
    mocked.saveVaultSnapshot.mockRejectedValueOnce(new Error("disk full"));
    const user = userEvent.setup();
    await openSectionAndEnterEdit(user);
    await user.click(screen.getByRole("button", { name: "Save form changes" }));
    expect(await screen.findByRole("button", { name: "Save form changes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done editing" })).toBeInTheDocument();
  });
});

describe("Dashboard restore handoff", () => {
  it("locks the UI after a successful backup restore", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue("C:\\Backups\\vault.lsvbackup");
    mocked.restoreBackup.mockResolvedValue({ safetyBackupPath: "C:\\safety.sqlite3" });
    const { onLocked } = renderDashboard();
    await screen.findByText("Welcome, Dana");
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /^Backup$/ }));
    await user.click(screen.getByRole("button", { name: /Browse/ }));
    await user.type(screen.getByLabelText(/Backup password/), "backup password");
    await user.click(screen.getByRole("button", { name: /Restore from this backup/ }));
    await user.click(screen.getByRole("button", { name: "Yes, restore from backup" }));

    expect(mocked.restoreBackup).toHaveBeenCalledWith(
      "C:\\Backups\\vault.lsvbackup",
      "backup password",
    );
    expect(onLocked).toHaveBeenCalledWith(
      "Restore complete. Unlock the restored vault to verify its contents.",
    );
  });
});

describe("Section multi-record toggle", () => {
  beforeEach(() => {
    localStorage.setItem("lifescribe.packEditorEnabled", "true");
  });

  afterEach(() => {
    localStorage.clear();
  });

  // Password Manager is a true single-record section (no multiRecord,
  // no repeatable group) — the clean case for turning "add individual
  // entries" on the way Financial Accounts already works.
  async function editPasswordManagerSection(user: ReturnType<typeof userEvent.setup>) {
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    await user.click(screen.getByRole("button", { name: /^Password Manager/ }));
    await user.click(await screen.findByRole("button", { name: "Edit this form" }));
  }

  it("shows an unchecked 'allow multiple entries' toggle for a single-record section", async () => {
    const user = userEvent.setup();
    await editPasswordManagerSection(user);
    const toggle = screen.getByRole("checkbox", { name: /allow multiple entries/i });
    expect(toggle).not.toBeChecked();
    // The entry-name input only appears once multi-record is on.
    expect(screen.queryByLabelText(/entry name/i)).not.toBeInTheDocument();
  });

  it("turns the section multi-record with a custom entry name, persisted in customPack", async () => {
    const user = userEvent.setup();
    await editPasswordManagerSection(user);

    await user.click(screen.getByRole("checkbox", { name: /allow multiple entries/i }));

    const entryName = await screen.findByLabelText(/entry name/i);
    await user.clear(entryName);
    await user.type(entryName, "Login");

    await user.click(screen.getByRole("button", { name: "Save form changes" }));

    expect(mocked.saveVaultSnapshot).toHaveBeenCalled();
    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    const customPack = (snapshot as Record<string, unknown>).customPack as
      | import("../domain/formModel").FormPack
      | undefined;
    expect(customPack).toBeDefined();
    const section = customPack!.sections.find((s) => s.sectionKey === "password-manager")!;
    expect(section.multiRecord).toBe(true);
    // RecordList reads groups[0].title for the "Add …" button.
    expect(section.groups[0]!.title).toBe("Login");
  });
});

describe("Form structure editor — end-to-end", () => {
  beforeEach(() => {
    localStorage.setItem("lifescribe.packEditorEnabled", "true");
  });

  afterEach(() => {
    localStorage.clear();
  });

  /**
   * Helper: render, wait for welcome, navigate to Digital Executors, enter
   * editing. The master-detail structure editor is section-level and renders
   * every field regardless of whether any records exist, so no record needs to
   * be added first.
   */
  async function openSectionInEditMode(user: ReturnType<typeof userEvent.setup>) {
    renderDashboard();
    await screen.findByText("Welcome, Dana");
    await user.click(sidebarSectionButton());
    const editBtn = await screen.findByRole("button", { name: "Edit this form" });
    await user.click(editBtn);
  }

  // ---------------------------------------------------------------------------
  // Scenario 1: Label edit persists in the snapshot's customPack (R2, R6)
  // ---------------------------------------------------------------------------
  it("label change is persisted in customPack after Save form changes", async () => {
    const user = userEvent.setup();
    await openSectionInEditMode(user);

    // Select the protected "Full name" field so it loads into the property panel.
    await user.click(screen.getByRole("button", { name: "Edit field Full name" }));

    // The panel's Label input is pre-filled with the field's current label.
    const labelInput = screen.getByLabelText("Label");
    expect((labelInput as HTMLInputElement).value).toBe("Full name");

    await user.clear(labelInput);
    await user.type(labelInput, "Legal full name");

    await user.click(screen.getByRole("button", { name: "Save form changes" }));
    expect(mocked.saveVaultSnapshot).toHaveBeenCalled();

    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    const snapshotRecord = snapshot as Record<string, unknown>;
    const customPack = snapshotRecord.customPack as import("../domain/formModel").FormPack | undefined;
    expect(customPack).toBeDefined();

    // Find the digital-executors section in the saved customPack.
    const executorsSection = customPack!.sections.find(
      (s) => s.sectionKey === "digital-executors",
    );
    expect(executorsSection).toBeDefined();

    // At least one field in the section should have the updated label.
    const allFields = executorsSection!.groups.flatMap((g) => g.fields);
    const renamedField = allFields.find((f) => f.label === "Legal full name");
    expect(renamedField).toBeDefined();
  });

  // ---------------------------------------------------------------------------
  // Scenario 2: Added field appears in the customPack after Save form changes (R3)
  // ---------------------------------------------------------------------------
  it("added field appears in customPack after Save form changes", async () => {
    const user = userEvent.setup();
    await openSectionInEditMode(user);

    // Each group offers a type-picker <select> labeled "Add field to <group>".
    const addSelect = screen.getByLabelText(/Add field to Executor/i);
    await user.selectOptions(addSelect, "text");

    await user.click(screen.getByRole("button", { name: "Save form changes" }));
    expect(mocked.saveVaultSnapshot).toHaveBeenCalled();

    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    const snapshotRecord = snapshot as Record<string, unknown>;
    const customPack = snapshotRecord.customPack as import("../domain/formModel").FormPack | undefined;
    expect(customPack).toBeDefined();

    const executorsSection = customPack!.sections.find(
      (s) => s.sectionKey === "digital-executors",
    );
    expect(executorsSection).toBeDefined();

    const executorGroup = executorsSection!.groups.find((g) => g.groupKey === "executor");
    expect(executorGroup).toBeDefined();

    // Default pack has 10 fields in the executor group; after adding one it should have 11.
    expect(executorGroup!.fields.length).toBeGreaterThanOrEqual(11);
  });

  // ---------------------------------------------------------------------------
  // Scenario 3: Protected field has no Remove button in editing state (R4)
  // ---------------------------------------------------------------------------
  it("protected fields have no Remove field button while in editing state", async () => {
    const user = userEvent.setup();
    await openSectionInEditMode(user);

    // "Full name" (executorName) and "Role" (executorRole) are protected — the
    // FieldList omits their delete adorner. A non-protected field ("Relationship")
    // still exposes one, confirming the mechanism is active.
    expect(screen.queryByRole("button", { name: "Remove field Full name" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove field Role" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Remove field Relationship" }),
    ).toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // Scenario 4: Retype-with-data auto-migration emits a retypeField step (R5)
  // ---------------------------------------------------------------------------
  it("changing a non-protected field type emits a retypeField migration step in customPack", async () => {
    const user = userEvent.setup();
    await openSectionInEditMode(user);

    // Select "Relationship" (systemKey executorRelationship, default type "text")
    // to load it into the property panel, then change its Type to "textarea".
    await user.click(screen.getByRole("button", { name: "Edit field Relationship" }));
    const typeSelect = screen.getByLabelText("Type");
    await user.selectOptions(typeSelect, "textarea");

    await user.click(screen.getByRole("button", { name: "Save form changes" }));
    expect(mocked.saveVaultSnapshot).toHaveBeenCalled();

    const [snapshot] = mocked.saveVaultSnapshot.mock.calls[0];
    const snapshotRecord = snapshot as Record<string, unknown>;
    const customPack = snapshotRecord.customPack as import("../domain/formModel").FormPack | undefined;
    expect(customPack).toBeDefined();

    // schemaVersion should be bumped from 1 to 2 because a retypeField migration was derived.
    expect(customPack!.schemaVersion).toBe(2);

    // The migrations array should contain a step with a retypeField operation.
    const steps = customPack!.migrations;
    expect(steps.length).toBeGreaterThanOrEqual(1);
    const lastStep = steps[steps.length - 1];
    const retypeOp = lastStep.operations.find((op) => op.op === "retypeField");
    expect(retypeOp).toBeDefined();
    expect(retypeOp).toMatchObject({
      op: "retypeField",
      sectionKey: "digital-executors",
      systemKey: "executorRelationship",
      toType: "textarea",
    });
  });

  // ---------------------------------------------------------------------------
  // Scenario 5: Turning the toggle off hides ALL editing affordances (R1)
  // ---------------------------------------------------------------------------
  it("turning the Form Editor toggle off hides all editing affordances", async () => {
    const user = userEvent.setup();
    await openSectionInEditMode(user);

    // Confirm we are in editing state with the structure editor visible.
    expect(screen.getByRole("button", { name: "Save form changes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done editing" })).toBeInTheDocument();
    expect(document.querySelector(".section-structure-editor")).toBeInTheDocument();

    // Turn the Form Editor toggle off.
    const toggle = screen.getByRole("checkbox", { name: /form editor/i });
    await user.click(toggle);

    // All editing affordances must be gone.
    expect(screen.queryByRole("button", { name: "Save form changes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Done editing" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit this form" })).not.toBeInTheDocument();
    // The structure editor must be unmounted.
    expect(document.querySelector(".section-structure-editor")).not.toBeInTheDocument();
    // Group-level add-field controls should also be absent.
    expect(screen.queryByLabelText(/Add field to/i)).not.toBeInTheDocument();
  });
});

describe("Dashboard Settings page", () => {
  it("shows Settings in the main pane with the sidebar nav intact, and a section returns to the dashboard", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Settings$/ }));

    // Settings renders in the right pane...
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    // ...showing the Vault location section, and no form options (R14).
    expect(await screen.findByText("Vault location")).toBeInTheDocument();
    expect(screen.queryByText("Vault options")).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    // ...while the left navigation stays put (a guided-checklist section is still there).
    expect(sidebarSectionButton()).toBeInTheDocument();

    // Navigating to a section from the sidebar leaves Settings.
    await user.click(sidebarSectionButton());
    expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
  });
});

describe("Dashboard Help page", () => {
  it("shows Help in the main pane with the sidebar nav intact, and a section returns to the dashboard", async () => {
    renderDashboard();
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Help$/ }));

    // Help renders in the right pane, showing the guide's own top-level heading...
    expect(
      await screen.findByRole("heading", { name: /LifeScribe Vault — User Guide/i, level: 1 }),
    ).toBeInTheDocument();
    // ...while the left navigation stays put (a guided-checklist section is still there).
    expect(sidebarSectionButton()).toBeInTheDocument();

    // Navigating to a section from the sidebar leaves Help.
    await user.click(sidebarSectionButton());
    expect(
      screen.queryByRole("heading", { name: /LifeScribe Vault — User Guide/i, level: 1 }),
    ).not.toBeInTheDocument();
  });
});

describe("Dashboard vault relocation", () => {
  async function openMoveConfirmation(onLocked: (notice?: string) => void) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue("E:\\NewHome");

    render(<Dashboard ownerNameHint="Dana" onLocked={onLocked} />);
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Settings$/ }));
    await screen.findByRole("heading", { name: "Settings" });
    // The section shows the directory the status command reported.
    expect(
      await screen.findByText("C:\\Users\\test\\AppData\\Roaming\\LifeScribe"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /move vault/i }));
    await screen.findByRole("button", { name: /^move and lock$/i });
    return user;
  }

  it("locks BEFORE moving, then reports the new home on the locked screen", async () => {
    const calls: string[] = [];
    mocked.lockVault.mockImplementation(async () => {
      calls.push("lock");
      return { unlocked: false, vaultExists: true, vaultDir: "C:\\Old", vaultDirAvailable: true };
    });
    mocked.relocateVault.mockImplementation(async () => {
      calls.push("relocate");
      return { vaultDir: "E:\\NewHome", originalsRemoved: true };
    });

    const onLocked = vi.fn();
    const user = await openMoveConfirmation(onLocked);
    await user.click(screen.getByRole("button", { name: /^move and lock$/i }));

    // relocate_vault rejects on an unlocked vault, so the order is load-bearing.
    expect(calls).toEqual(["lock", "relocate"]);
    expect(mocked.relocateVault).toHaveBeenCalledWith("E:\\NewHome");
    expect(onLocked).toHaveBeenCalledWith("Your vault now lives in E:\\NewHome.");
  });

  it("says so when the old copies could not be removed", async () => {
    mocked.relocateVault.mockResolvedValue({
      vaultDir: "E:\\NewHome",
      originalsRemoved: false,
    });

    const onLocked = vi.fn();
    const user = await openMoveConfirmation(onLocked);
    await user.click(screen.getByRole("button", { name: /^move and lock$/i }));

    // A second copy of encrypted vault data is left on disk: the user is told
    // where, rather than the notice being swallowed.
    expect(onLocked).toHaveBeenCalledWith(
      expect.stringContaining("The old copies could not be removed automatically"),
    );
    expect(onLocked).toHaveBeenCalledWith(expect.stringContaining("E:\\NewHome"));
  });

  it("reports a failed move on the locked screen (the lock already happened)", async () => {
    mocked.relocateVault.mockRejectedValue(new Error("StorageError"));

    const onLocked = vi.fn();
    const user = await openMoveConfirmation(onLocked);
    await user.click(screen.getByRole("button", { name: /^move and lock$/i }));

    expect(onLocked).toHaveBeenCalledWith(expect.stringContaining("could not be moved"));
  });

  it("stashes dirty edits before locking to move", async () => {
    mocked.relocateVault.mockResolvedValue({
      vaultDir: "E:\\NewHome",
      originalsRemoved: true,
    });

    const onLocked = vi.fn();
    const { open } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(open).mockResolvedValue("E:\\NewHome");

    render(<Dashboard ownerNameHint="Dana" onLocked={onLocked} />);
    await screen.findByText("Welcome, Dana");

    const user = userEvent.setup();
    // Make an unsaved edit, then move the vault from Settings.
    await user.click(sidebarSectionButton());
    await user.click(await screen.findByRole("button", { name: "Add Executor" }));
    fireEvent.change(screen.getByLabelText("Full name"), { target: { value: "Unsaved" } });

    await user.click(screen.getByRole("button", { name: /^Settings$/ }));
    await screen.findByRole("heading", { name: "Settings" });
    await user.click(screen.getByRole("button", { name: /move vault/i }));
    await user.click(await screen.findByRole("button", { name: /^move and lock$/i }));

    // The move goes through the normal lock path, so unsaved work is stashed
    // encrypted rather than discarded.
    expect(mocked.stashDraft).toHaveBeenCalled();
    expect(onLocked).toHaveBeenCalledWith("Your vault now lives in E:\\NewHome.");
  });
});

describe("Dashboard auto-lock", () => {
  async function flushMount() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  function makeDirty(name: string) {
    fireEvent.click(sidebarSectionButton());
    fireEvent.click(screen.getByRole("button", { name: "Add Executor" }));
    fireEvent.change(screen.getByLabelText("Full name"), { target: { value: name } });
  }

  it("stashes the dirty draft and then locks when the inactivity timer fires", async () => {
    vi.useFakeTimers();
    const { onLocked } = renderDashboard();
    await flushMount();
    makeDirty("Dana Estate");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INACTIVITY_LOCK_MS);
    });

    expect(mocked.stashDraft).toHaveBeenCalledTimes(1);
    expect(mocked.lockVault).toHaveBeenCalledTimes(1);
    // Stash strictly BEFORE lock (the key must still exist for the stash).
    expect(mocked.stashDraft.mock.invocationCallOrder[0]).toBeLessThan(
      mocked.lockVault.mock.invocationCallOrder[0],
    );
    const payload = mocked.stashDraft.mock.calls[0][0] as {
      sections: Array<{ sectionKey: string; values: { records: Array<{ values: Record<string, string> }> } }>;
    };
    expect(payload.sections[0].sectionKey).toBe(SECTION_KEY);
    expect(payload.sections[0].values.records[0].values.executorName).toBe("Dana Estate");
    expect(onLocked).toHaveBeenCalledTimes(1);
  });

  it("locks without stashing when nothing is dirty", async () => {
    vi.useFakeTimers();
    const { onLocked } = renderDashboard();
    await flushMount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INACTIVITY_LOCK_MS);
    });

    expect(mocked.stashDraft).not.toHaveBeenCalled();
    expect(mocked.lockVault).toHaveBeenCalledTimes(1);
    expect(onLocked).toHaveBeenCalledTimes(1);
  });

  it("user activity resets the timer; unmounting (locked) makes it inert", async () => {
    vi.useFakeTimers();
    const { onLocked, unmount } = renderDashboard();
    await flushMount();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INACTIVITY_LOCK_MS - 60_000);
    });
    // Activity one minute before the deadline pushes it out again.
    act(() => {
      window.dispatchEvent(new Event("pointermove"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INACTIVITY_LOCK_MS - 60_000);
    });
    expect(mocked.lockVault).not.toHaveBeenCalled();
    expect(onLocked).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocked.lockVault).toHaveBeenCalledTimes(1);
    expect(onLocked).toHaveBeenCalledTimes(1);

    // Once locked the dashboard unmounts — the timer is gone with it.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INACTIVITY_LOCK_MS * 3);
    });
    expect(mocked.lockVault).toHaveBeenCalledTimes(1);
  });

  it("round-trips the stashed draft back into the section on the next unlock", async () => {
    vi.useFakeTimers();
    const first = renderDashboard();
    await flushMount();
    makeDirty("Dana Estate");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INACTIVITY_LOCK_MS);
    });
    const stashed = mocked.stashDraft.mock.calls[0][0];
    first.unmount();
    vi.useRealTimers();

    // Next session: the same payload comes back from take_draft.
    mocked.takeDraft.mockResolvedValue({
      draft: stashed,
      corrupt: false,
      staleGeneration: false,
      stashedAt: "2026-06-11T09:30:00Z",
    });
    renderDashboard();
    expect(await screen.findByText(/were restored/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dana Estate" })).toBeInTheDocument();
  });
});
