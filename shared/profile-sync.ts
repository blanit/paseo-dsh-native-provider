import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** Home-level files the sync UI can copy into the isolated bridge home. */
export const SYNC_FILES = [".env", ".credentials.yaml", "AGENTS.md"] as const;
export type SyncFile = (typeof SYNC_FILES)[number];

const sourceProfile = z.string().min(1);

export const inspectProfileSync = defineRpc({
  name: "profile-sync.inspect",
  input: z.object({ sourceProfile: sourceProfile.default("desktop") }).strict(),
  output: z
    .object({
      sourceHome: z.string(),
      sourceProfile: z.string(),
      targetHome: z.string(),
      targetProfile: z.string(),
      sourceBundles: z.array(z.string()),
      targetBundles: z.array(z.string()),
      files: z.array(
        z
          .object({
            name: z.enum(SYNC_FILES),
            sourceExists: z.boolean(),
            targetExists: z.boolean(),
            differs: z.boolean(),
          })
          .strict(),
      ),
      settingsExists: z.boolean(),
      settingsDiffers: z.boolean(),
    })
    .strict(),
});

export const applyProfileSync = defineRpc({
  name: "profile-sync.apply",
  input: z
    .object({
      sourceProfile,
      syncSettings: z.boolean(),
      files: z.array(z.enum(SYNC_FILES)),
      addBundles: z.array(z.string()),
      removeBundles: z.array(z.string()),
    })
    .strict(),
  output: z.object({ plan: z.array(z.string()) }).strict(),
});
