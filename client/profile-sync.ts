import { Fragment, createElement, useEffect, useState } from "react";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  applyProfileSync,
  inspectProfileSync,
  SYNC_FILES,
  type SyncFile,
} from "../shared/profile-sync.js";
import { dshRuntimeInspect } from "../shared/dsh-runtime.js";

const h = createElement as (type: any, props?: any, ...children: any[]) => any;
const ALWAYS_INSTALLED = new Set([
  "@deepseek-ai/dsh-base",
  "dsh-paseo-bridge",
  "@deepseek-ai/dsh-experimental-auto-review",
]);

type Inspection = RpcOutput<typeof inspectProfileSync>;
type DshRuntime = RpcOutput<typeof dshRuntimeInspect>;

function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

/** Body shared by the settings screen and the standalone sidebar screen. */
function ProfileSyncContent() {
  const inspect = useRpc(inspectProfileSync);
  const inspectRuntime = useRpc(dshRuntimeInspect);
  const apply = useRpc(applyProfileSync);
  const toast = useToast();
  const [sourceProfile, setSourceProfile] = useState("desktop");
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [runtime, setRuntime] = useState<DshRuntime | null>(null);
  const [syncSettings, setSyncSettings] = useState(false);
  const [files, setFiles] = useState<SyncFile[]>([...SYNC_FILES]);
  const [addBundles, setAddBundles] = useState<string[]>([]);
  const [removeBundles, setRemoveBundles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function refresh(profile = sourceProfile): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const [next, nextRuntime] = await Promise.all([
        inspect({ sourceProfile: profile }),
        inspectRuntime({}),
      ]);
      setInspection(next);
      setRuntime(nextRuntime);
    } catch (caught) {
      setInspection(null);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function runApply(): Promise<void> {
    if (!inspection) return;
    setBusy(true);
    setError("");
    try {
      const selectedFiles = files.filter((name) =>
        inspection.files.some((file) => file.name === name && file.differs),
      );
      const result = await apply({
        sourceProfile,
        syncSettings,
        files: selectedFiles,
        addBundles,
        removeBundles,
      });
      toast.show(result.plan.length > 0 ? result.plan.join("\n") : "Nothing to sync.", {
        variant: "success",
      });
      setSyncSettings(false);
      setAddBundles([]);
      setRemoveBundles([]);
      await refresh();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  function toggleFile(name: SyncFile, value: boolean): void {
    setFiles((current) =>
      value ? [...new Set([...current, name])] : current.filter((entry) => entry !== name),
    );
  }

  function toggleBundle(
    list: string[],
    setList: (value: string[]) => void,
    name: string,
    value: boolean,
  ): void {
    setList(value ? [...new Set([...list, name])] : list.filter((entry) => entry !== name));
  }

  const fileChanges = inspection?.files.filter((file) => file.differs) ?? [];
  const addableBundles =
    inspection?.sourceBundles.filter(
      (name) => !inspection.targetBundles.includes(name) && !ALWAYS_INSTALLED.has(name),
    ) ?? [];
  const removableBundles =
    inspection?.targetBundles.filter(
      (name) => !inspection.sourceBundles.includes(name) && !ALWAYS_INSTALLED.has(name),
    ) ?? [];
  const selectedFileChanges = fileChanges.filter((file) => files.includes(file.name));
  const hasDifferences =
    inspection !== null &&
    (inspection.settingsDiffers ||
      fileChanges.length > 0 ||
      addableBundles.length > 0 ||
      removableBundles.length > 0);
  const hasSelection =
    inspection !== null &&
    (syncSettings ||
      selectedFileChanges.length > 0 ||
      addBundles.length > 0 ||
      removeBundles.length > 0);
  const summary = !inspection
    ? "Compare with another profile to see what needs updating."
    : !hasDifferences
      ? "All files and bundles match the source profile."
      : [
          inspection.settingsDiffers ? "settings.yaml" : null,
          ...fileChanges.map((file) => file.name),
          addableBundles.length > 0
            ? `${plural(addableBundles.length, "optional source bundle")}`
            : null,
          removableBundles.length > 0
            ? `${plural(removableBundles.length, "optional bridge bundle")}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ");

  return h(
    Fragment,
    null,
    h(
      SettingsSection,
      { title: "DSH profile sync" },
      h(
        SettingsCard,
        null,
        h(SettingsInput, {
          label: "Source profile",
          hint: "Compare with this profile",
          initialValue: sourceProfile,
          onChangeText: (value: string) => {
            setSourceProfile(value);
            setInspection(null);
            setSyncSettings(false);
            setAddBundles([]);
            setRemoveBundles([]);
            setError("");
          },
          disabled: busy,
        }),
        h(SettingsAction, {
          label: "Compare",
          actionLabel: busy ? "Comparing..." : "Refresh",
          onPress: () => void refresh(),
          disabled: busy,
        }),
        h(SettingsRow, {
          label: "Changes from source",
          hint: error || summary,
          error: error || undefined,
        }),
        h(SettingsAction, {
          label: "Update",
          actionLabel: busy
            ? "Working..."
            : hasSelection
              ? "Update now"
              : hasDifferences
                ? "Select items"
                : "Up to date",
          onPress: () => void runApply(),
          disabled: busy || !hasSelection,
        }),
      ),
    ),
    h(
      SettingsSection,
      { title: "DSH runtime" },
      h(
        SettingsCard,
        null,
        h(SettingsRow, {
          label: "Bridge command",
          hint: runtime?.command ?? "Checking...",
        }),
        h(SettingsRow, {
          label: "Bridge DSH version",
          hint: runtime?.version ?? runtime?.error ?? "Checking...",
          error:
            runtime !== null && !runtime.supported
              ? runtime.error ?? `Requires ${runtime.minimum} or newer`
              : undefined,
        }),
        h(SettingsRow, {
          label: "Required version",
          hint: runtime ? `>= ${runtime.minimum}` : "Checking...",
        }),
        h(SettingsRow, {
          label: "Source profile",
          hint: inspection
            ? `${inspection.sourceProfile} · profiles do not store a runtime version`
            : "Compare a source profile to inspect its configuration.",
        }),
      ),
    ),
    ...(inspection?.settingsDiffers || fileChanges.length > 0
      ? [
          h(
            SettingsSection,
            { title: "Changed files" },
            h(
              SettingsCard,
              null,
              inspection?.settingsDiffers
                ? h(SettingsSwitch, {
                    key: "settings.yaml",
                    label: "settings.yaml",
                    hint: "Different from source; select to copy",
                    value: syncSettings,
                    onValueChange: setSyncSettings,
                    disabled: busy,
                  })
                : null,
              ...fileChanges.map((file) =>
                h(SettingsSwitch, {
                  key: file.name,
                  label: file.name,
                  hint: "Different from source",
                  value: files.includes(file.name),
                  onValueChange: (value: boolean) => toggleFile(file.name, value),
                  disabled: busy,
                }),
              ),
            ),
          ),
        ]
      : []),
    ...(addableBundles.length > 0
      ? [
          h(
            SettingsSection,
            { title: "Optional source bundles" },
            h(
              SettingsCard,
              null,
              ...addableBundles.map((name) =>
                h(SettingsSwitch, {
                  key: `add-${name}`,
                  label: name,
                  hint: "Not installed in the bridge; select to add",
                  value: addBundles.includes(name),
                  onValueChange: (value: boolean) =>
                    toggleBundle(addBundles, setAddBundles, name, value),
                  disabled: busy,
                }),
              ),
            ),
          ),
        ]
      : []),
    ...(removableBundles.length > 0
      ? [
          h(
            SettingsSection,
            { title: "Optional bridge-only bundles" },
            h(
              SettingsCard,
              null,
              ...removableBundles.map((name) =>
                h(SettingsSwitch, {
                  key: `remove-${name}`,
                  label: name,
                  hint: "Not present in source; select to remove",
                  value: removeBundles.includes(name),
                  onValueChange: (value: boolean) =>
                    toggleBundle(removeBundles, setRemoveBundles, name, value),
                  disabled: busy,
                }),
              ),
            ),
          ),
        ]
      : []),
  );
}

export function ProfileSyncSettings() {
  return h(ProfileSyncContent);
}

/** Standalone screen body; Paseo owns the route chrome, not page padding. */
export function ProfileSyncScreen({ theme, layout }: PluginScreenProps) {
  return h(
    View,
    { style: { flex: 1, backgroundColor: theme.colors.surface0 } },
    h(
      ScrollView,
      {
        style: { flex: 1 },
        contentContainerStyle: {
          padding: layout.compact ? 16 : 24,
          paddingBottom: 32,
        },
      },
      h(ProfileSyncContent),
    ),
  );
}
