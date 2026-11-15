/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as Api from "@api/index";
import { getNeededApiPlugins, isPluginEnabled, pluginRequiresRestart, startDependenciesRecursive, startPlugin, stopPlugin } from "@api/PluginManager";
import { SettingsStore } from "@api/Settings";
import { disableStyle, enableStyle, styleMap } from "@api/Styles";
import * as Components from "@components/index";
import type { UserPluginBundle } from "@main/userPlugins";
import { Plugin } from "@utils/types";
import * as Webpack from "@webpack";
import { onceReady } from "@webpack";
import * as Common from "@webpack/common";
import { Alerts, showToast } from "@webpack/common";

import Plugins, { PluginMeta } from "~plugins";

import * as Util from "./index";
import { Logger } from "./Logger";
import { promptToRestart } from "./promptToRestart";
import * as Types from "./types";

const logger = new Logger("UserPlugins");
const applied = new Map<string, { bundle: UserPluginBundle; plugin: Plugin | null; }>();
const pending = new Map<string, UserPluginBundle>();
const failures = new Map<string, string>();
const reloadListeners = new Set<() => void>();
const apis: Record<string, unknown> = Api;

let plainStyles: string[] = [];

function addPlainStyle(name: string, source: string) {
    styleMap.set(name, { name, source, classNames: {}, dom: null });
    plainStyles.push(name);
    return name;
}

function attachStyles(p: Plugin, styles: string[]) {
    const { start, stop } = p;

    p.start = function (this: Plugin) {
        styles.forEach(enableStyle);
        start?.call(this);
    };
    p.stop = function (this: Plugin) {
        stop?.call(this);
        styles.forEach(disableStyle);
    };
}

function resolveModule(id: string): object {
    if (id === "@user-plugin/internal") return { addPlainStyle };
    if (id === "ts-pattern") return { get match() { return Common.match; }, get P() { return Common.P; } };
    if (id === "@shared/debounce" || id === "@shared/onceDefined") return Util;
    if (id === "@webpack") return Webpack;
    if (id === "@webpack/common") return Common;
    if (id === "@utils/types") return { __esModule: true, ...Types };
    if (id === "@components/ErrorBoundary") return { __esModule: true, default: Components.ErrorBoundary };
    if (id === "@vencord/discord-types") return {};
    if (id.startsWith("@api/")) {
        const api = apis[id.slice(5)];
        if (typeof api === "object" && api) return api;
    }
    if (id.startsWith("@utils/")) return Util;
    if (id.startsWith("@components/")) return Components;

    throw new Error(`Cannot import ${id} from a user plugin.`);
}

function reportError(id: string, message: string) {
    logger.error(message);
    onceReady.then(() => showToast({ text: `User plugin ${id} failed, check the console for details.`, variant: "critical" }));
}

export async function installUserPluginFromUrl(url: string) {
    const result = await VencordNative.userPlugins.installFromUrl(url);

    if ("error" in result) showToast({ text: result.error, variant: "critical" });
    else showToast({ text: `Downloaded ${result.id}. Approve it in the plugin list to load it.`, variant: "success" });

    return !("error" in result);
}

export async function checkUserPluginUpdates() {
    const { updated, failed } = await VencordNative.userPlugins.update();

    if (failed.length) showToast({ text: `Could not check ${failed.join(", ")}.`, variant: "critical" });
    if (updated.length) showToast({ text: `Updated ${updated.join(", ")}. Approve the new version to load it.`, variant: "success" });
    else if (!failed.length) showToast({ text: "Your downloaded plugins are up to date.", variant: "success" });
}

export function onUserPluginsReload(cb: () => void) {
    reloadListeners.add(cb);
    return () => void reloadListeners.delete(cb);
}

export const isPendingApproval = (name: string) => pending.has(name);
export const getPending = (name: string) => pending.get(name);
export const getUserPluginError = (name: string) => failures.get(name);

function stub(name: string, description: string) {
    return Types.default({ name, description, authors: [] });
}

function evaluate(bundle: UserPluginBundle) {
    const { id, approved, manifest, code, error, prebuilt, changed } = bundle;

    if (!approved) {
        pending.set(id, bundle);
        const author = manifest?.authors?.length ? ` Packed by ${manifest.authors.join(", ")}.` : "";
        const built = manifest?.prebuilt ? " It also ships prebuilt code that cannot be compared with its sources." : "";
        const state = changed ? "This plugin file changed after you approved it, so the new version has not run. Approve it again to load it." : "Waiting for your approval. The code of this plugin has not run yet.";
        return stub(id, `${state}${author}${built}`);
    }

    if (code == null) {
        failures.set(id, `Failed to build ${id}\n${error}`);
        reportError(id, `Failed to build ${id}\n${error}`);
        return stub(id, "This plugin failed to build. Click the card to see why.");
    }

    if (prebuilt) logger.warn(`${id} runs prebuilt code. It cannot be checked against its sources.`);

    try {
        plainStyles = [];
        const module: { exports: { default?: Plugin; }; } = { exports: {} };
        new Function("module", "exports", "require", code)(module, module.exports, resolveModule);

        const plugin = module.exports.default;
        if (!plugin) throw new Error("The plugin has no default export.");

        if (plainStyles.length) attachStyles(plugin, plainStyles);
        return plugin;
    } catch (e) {
        failures.set(id, `Failed to load ${id}\n${e}`);
        reportError(id, `Failed to load ${id}\n${e}`);
        return stub(id, "This plugin failed to load. Click the card to see why.");
    }
}

function register(id: string, p: Plugin) {
    if (p.name in Plugins) {
        reportError(id, `${id}: a plugin named ${p.name} already exists.`);
        return false;
    }

    Plugins[p.name] = p;
    PluginMeta[p.name] = { folderName: `userplugins/${id}`, userPlugin: true };
    return true;
}

function setup(p: Plugin) {
    if (pending.has(p.name) || failures.has(p.name)) return;

    if (p.settings) {
        p.settings.pluginName = p.name;
        for (const [key, def] of Object.entries(p.settings.def)) {
            if (def.onChange) SettingsStore.addChangeListener(`plugins.${p.name}.${key}`, def.onChange);
        }
    }

    for (const key of ["onBeforeMessageEdit", "onBeforeMessageSend", "onMessageClick", "renderMemberListDecorator", "renderMessageAccessory", "renderMessageDecoration", "renderNicknameIcon"] as const) {
        p[key] &&= (p[key] as Function).bind(p) as never;
    }

    if (!isPluginEnabled(p.name)) return;

    if (pluginRequiresRestart(p)) {
        promptToRestart("relaunch", { subtitle: `${p.name} has patches, so a restart is required to apply them.` });
        return;
    }

    p.dependencies = [...new Set([...p.dependencies ?? [], ...getNeededApiPlugins(p)])];
    startDependenciesRecursive(p);
    startPlugin(p);
}

function unload(p: Plugin) {
    if (p.started) stopPlugin(p);

    if (p.settings) {
        for (const [key, def] of Object.entries(p.settings.def)) {
            if (def.onChange) SettingsStore.removeChangeListener(`plugins.${p.name}.${key}`, def.onChange);
        }
    }

    delete Plugins[p.name];
    pending.delete(p.name);
    failures.delete(p.name);
}

const isSameBundle = (a: UserPluginBundle, b: UserPluginBundle) => a.approved === b.approved && a.code === b.code && a.error === b.error;

function load(bundle: UserPluginBundle, hot: boolean) {
    const plugin = evaluate(bundle);
    const ok = register(bundle.id, plugin);

    applied.set(bundle.id, { bundle, plugin: ok ? plugin : null });
    if (ok && hot) setup(plugin);

    return ok;
}

function reloadUserPlugins(bundles: UserPluginBundle[]) {
    let changed = false;
    let failed = false;
    const ids = new Set(bundles.map(b => b.id));

    for (const [id, { plugin }] of applied) {
        if (ids.has(id)) continue;

        if (plugin) unload(plugin);
        applied.delete(id);
        changed = true;
    }

    for (const bundle of bundles) {
        const previous = applied.get(bundle.id);
        if (previous && isSameBundle(previous.bundle, bundle)) continue;

        if (previous?.plugin) unload(previous.plugin);
        changed = true;
        if (!load(bundle, true)) failed = true;
    }

    if (!changed) return;

    if (!failed) showToast({ text: "Reloaded user plugins.", variant: "success" });
    reloadListeners.forEach(cb => cb());
}

export async function importUserPlugin(overwrite = false) {
    const result = await VencordNative.userPlugins.import(overwrite);

    if ("exists" in result) {
        Alerts.show({
            title: `Replace ${result.exists}?`,
            body: "A plugin with this name is already installed. Replacing it resets its approval, so you will need to approve the new version again.",
            confirmText: "Replace",
            cancelText: "Cancel",
            onConfirm: () => importUserPlugin(true)
        });
    } else if ("error" in result) {
        showToast({ text: result.error, variant: "critical" });
    } else if ("id" in result) {
        showToast({ text: `Imported ${result.id}. Approve it in the plugin list to load it.`, variant: "success" });
    }
}

export async function exportUserPlugin(plugin: Plugin) {
    const result = await VencordNative.userPlugins.export(PluginMeta[plugin.name].folderName.split("/").pop() ?? plugin.name, {
        name: plugin.name,
        description: plugin.description,
        authors: plugin.authors.map(author => author.name)
    });

    if ("path" in result) showToast({ text: `Exported ${result.path.split(/[\\/]/).pop()}.`, variant: "success" });
    else if ("error" in result) showToast({ text: result.error, variant: "critical" });
}

export function loadUserPlugins() {
    if (IS_WEB) return;

    for (const bundle of VencordNative.userPlugins.get() ?? []) load(bundle, false);

    VencordNative.userPlugins.addChangeListener(reloadUserPlugins);
}
