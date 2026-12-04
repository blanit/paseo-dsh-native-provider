import { createElement, useEffect, useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  applyProfileSync,
  inspectProfileSync,
  SYNC_FILES,
  type SyncFile,
} from "../shared/profile-sync.js";

const h = createElement as (type: any, props?: any, ...children: any[]) => any;
const ALWAYS_INSTALLED = new Set([
  "@deepseek-ai/dsh-base",
  "dsh-paseo-bridge",
  "@deepseek-ai/dsh-experimental-auto-review",
]);

type Inspection = RpcOutput<typeof inspectProfileSync>;

/** Settings and source-profile selection for the isolated bridge home. */
export function ProfileSyncSettings() {
  const inspect = useRpc(inspectProfileSync);
  const apply = useRpc(applyProfileSync);
  const toast = useToast();
  const [sourceProfile, setSourceProfile] = useState("desktop");
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [syncSettings, setSyncSettings] = useState(true);
  const [files, setFiles] = useState<SyncFile[]>([...SYNC_FILES]);
  const [addBundles, setAddBundles] = useState<string[]>([]);
  const [removeBundles, setRemoveBundles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  async function refresh(profile = sourceProfile): Promise<void> {
    setBusy(true);
    try {
      const next = await inspect({ sourceProfile: profile });
      setInspection(next);
      setStatus(`Found ${next.sourceBundles.length} source bundles.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function runApply(): Promise<void> {
    setBusy(true);
    try {
      const availableFiles = files.filter(
        (name) => inspection?.files.find((file) => file.name === name)?.sourceExists,
      );
      const result = await apply({
        sourceProfile,
        syncSettings: syncSettings && Boolean(inspection?.settingsExists),
        files: availableFiles,
        addBundles,
        removeBundles,
      });
      toast.show(result.plan.length > 0 ? result.plan.join("\n") : "Nothing to sync.", {
        variant: "success",
      });
      setAddBundles([]);
      setRemoveBundles([]);
      await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus(message);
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

  const availableBundles = (inspection?.sourceBundles ?? []).filter(
    (name) => !inspection?.targetBundles.includes(name) && !ALWAYS_INSTALLED.has(name),
  );
  const removableBundles = (inspection?.targetBundles ?? []).filter(
    (name) => !ALWAYS_INSTALLED.has(name),
  );
  const bundleRows =
    availableBundles.length === 0
      ? [h(SettingsRow, { label: "No additional source bundles" })]
      : availableBundles.map((name) =>
          h(SettingsSwitch, {
            key: `add-${name}`,
            label: name,
            value: addBundles.includes(name),
            onValueChange: (value: boolean) =>
              toggleBundle(addBundles, setAddBundles, name, value),
            disabled: busy,
          }),
        );
  const removableRows =
    removableBundles.length === 0
      ? [h(SettingsRow, { label: "No removable bundles" })]
      : removableBundles.map((name) =>
          h(SettingsSwitch, {
            key: `remove-${name}`,
            label: name,
            hint: "Turn off to remove from the target manifest",
            value: !removeBundles.includes(name),
            onValueChange: (value: boolean) =>
              toggleBundle(removeBundles, setRemoveBundles, name, !value),
            disabled: busy,
          }),
        );

  return h(
    SettingsSection,
    { title: "DSH profile sync" },
    h(
      SettingsCard,
      null,
      h(SettingsInput, {
        label: "Source profile",
        hint: "Profile to read bundles and files from",
        initialValue: sourceProfile,
        onChangeText: setSourceProfile,
        disabled: busy,
      }),
      h(SettingsAction, {
        label: "Inspect source",
        actionLabel: "Refresh",
        onPress: () => void refresh(),
        disabled: busy,
      }),
      h(SettingsRow, {
        label: "Isolated home",
        hint: inspection
          ? `${inspection.targetHome} (${inspection.targetProfile})`
          : "Loading...",
      }),
      h(SettingsRow, {
        label: "Status",
        hint: status,
        error: status && inspection === null ? status : undefined,
      }),
    ),
    h(
      SettingsSection,
      { title: "Home files" },
      h(
        SettingsCard,
        null,
        h(SettingsSwitch, {
          label: "settings.yaml",
          hint: inspection?.settingsExists
            ? "Copied for the next bridge boot to import"
            : "No source settings.yaml",
          value: syncSettings,
          onValueChange: setSyncSettings,
          disabled: busy || !inspection?.settingsExists,
        }),
        ...SYNC_FILES.map((name) =>
          h(SettingsSwitch, {
            key: name,
            label: name,
            hint: inspection?.files.find((file) => file.name === name)?.sourceExists
              ? "Copy into the isolated home"
              : "Missing in source home",
            value: files.includes(name),
            onValueChange: (value: boolean) => toggleFile(name, value),
            disabled: busy || !inspection?.files.find((file) => file.name === name)?.sourceExists,
          }),
        ),
      ),
    ),
    h(
      SettingsSection,
      { title: "Import bundles" },
      h(
        SettingsCard,
        null,
        ...bundleRows,
      ),
    ),
    h(
      SettingsSection,
      { title: "Installed bundles" },
      h(
        SettingsCard,
        null,
        ...removableRows,
      ),
    ),
    h(SettingsAction, {
      label: "Apply changes",
      actionLabel: busy ? "Working..." : "Apply",
      onPress: () => void runApply(),
      disabled: busy || inspection === null,
    }),
  );
}
