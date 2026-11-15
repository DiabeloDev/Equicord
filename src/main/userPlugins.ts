/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { createHash } from "crypto";
import { type BrowserWindow, dialog } from "electron";
import type { Plugin } from "esbuild";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { readFile } from "fs/promises";
import { dirname, join, parse } from "path";

import { DATA_DIR, USER_PLUGINS_DIR } from "./utils/constants";
import { ensureSafePath } from "./utils/ensureSafePath";

export interface UserPluginManifest {
    format: 1;
    id: string;
    name: string;
    description: string;
    authors: string[];
    created: string;
    hash: string;
    prebuilt?: boolean;
}

export type ExportResult = { path: string; } | { canceled: true; } | { error: string; };
export type InstallUrlResult = { id: string; } | { error: string; };
export type UpdateUrlResult = { updated: string[]; failed: string[]; };
export type ImportResult = { id: string; } | { canceled: true; } | { exists: string; } | { error: string; };

export interface UserPluginBundle {
    id: string;
    approved: boolean;
    manifest?: Partial<UserPluginManifest>;
    code?: string;
    error?: string;
    prebuilt?: boolean;
    changed?: boolean;
    fileHash?: string;
    source?: string;
}

const CACHE_DIR = join(DATA_DIR, "PluginsCache");
const APPROVED_FILE = join(DATA_DIR, "approvedUserPlugins.json");
const SOURCES_FILE = join(DATA_DIR, "userPluginSources.json");
const MANIFEST_FILE = "plugin.json";
const PREBUILT_FILE = "plugin.built.js";
const PACKAGE_EXTENSION = ".uplugin";
const MAX_PACKAGE_SIZE = 20 * 1024 * 1024;
const VALID_ID = /^[\w][\w.-]{0,63}$/;
const ENTRY_FILES = ["index.tsx", "index.ts", "index.jsx", "index.js"];
const ASSET_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".ico", ".mp3", ".ogg", ".wav", ".woff", ".woff2", ".ttf", ".otf"];

const findRoot = () => ["..", "../.."].map(p => join(__dirname, p)).find(root => existsSync(join(root, "node_modules", "esbuild")));

function findEntry(dir: string, canDescend = true): string | undefined {
    const entry = ENTRY_FILES.map(f => join(dir, f)).find(existsSync);
    if (entry || !canDescend) return entry;

    const subDirs = readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== "__MACOSX");
    return subDirs.length === 1 ? findEntry(join(dir, subDirs[0].name), false) : undefined;
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function hashFiles(files: Record<string, Uint8Array>) {
    return sha256(Object.keys(files)
        .filter(name => name !== MANIFEST_FILE && !name.endsWith("/"))
        .sort()
        .map(name => `${name}\0${sha256(files[name])}`)
        .join("\n"));
}

function readManifest(path: string): Partial<UserPluginManifest> | undefined {
    const files = unzipSync(readFileSync(path), { filter: file => file.name === MANIFEST_FILE });
    if (!files[MANIFEST_FILE]) return undefined;

    try {
        return JSON.parse(strFromU8(files[MANIFEST_FILE]));
    } catch {
        return undefined;
    }
}

function extractZip(zipPath: string, id: string) {
    const files = unzipSync(readFileSync(zipPath));
    const manifest = files[MANIFEST_FILE] ? JSON.parse(strFromU8(files[MANIFEST_FILE])) as Partial<UserPluginManifest> : undefined;
    if (manifest?.hash && manifest.hash !== hashFiles(files)) throw new Error("This plugin file was changed after it was packed, so its integrity check failed.");

    const dest = join(CACHE_DIR, id);
    rmSync(dest, { recursive: true, force: true });

    for (const [name, data] of Object.entries(files)) {
        if (name.endsWith("/")) continue;

        const target = ensureSafePath(dest, name);
        if (!target) throw new Error(`Zip contains an unsafe path: ${name}`);

        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
    }

    return dest;
}

const userPluginResolver: Plugin = {
    name: "user-plugin-resolver",
    setup({ onResolve, onLoad }) {
        onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, () => ({
            errors: [{ text: "Cannot import from react. React and hooks should be imported from @webpack/common." }]
        }));
        onResolve({ filter: /^electron(\/.*)?$/ }, () => ({
            errors: [{ text: "Cannot import electron in a user plugin." }]
        }));

        onResolve({ filter: /\.css\?managed$/ }, ({ path, resolveDir }) => ({
            path: join(resolveDir, path.replace("?managed", "")),
            namespace: "managed-style"
        }));
        onLoad({ filter: /.*/, namespace: "managed-style" }, async ({ path }) => {
            const name = JSON.stringify(path);
            const source = JSON.stringify(await readFile(path, "utf-8"));

            return {
                loader: "js",
                contents: `(window.VencordStyles ??= new Map()).set(${name}, { name: ${name}, source: ${source}, classNames: {}, dom: null });export default ${name};`
            };
        });

        onResolve({ filter: /\.css$/ }, ({ path, resolveDir }) => ({
            path: join(resolveDir, path),
            namespace: "plain-style"
        }));
        onLoad({ filter: /.*/, namespace: "plain-style" }, async ({ path }) => ({
            loader: "js",
            contents: `import { addPlainStyle } from "@user-plugin/internal";export default addPlainStyle(${JSON.stringify(path)}, ${JSON.stringify(await readFile(path, "utf-8"))});`
        }));
    }
};

async function build(id: string, dir: string, isPackage: boolean): Promise<UserPluginBundle> {
    const prebuilt = join(dir, PREBUILT_FILE);

    try {
        const entry = findEntry(dir);
        if (!entry) throw new Error("Could not find an index.tsx, index.ts, index.jsx or index.js file.");

        const root = findRoot();
        if (!root) throw new Error("Could not find esbuild, and this plugin has no prebuilt code. Equicord needs to be built from source to run it.");

        const { build } = require(join(root, "node_modules", "esbuild")) as typeof import("esbuild");
        const { outputFiles } = await build({
            entryPoints: [entry],
            bundle: true,
            write: false,
            format: "cjs",
            platform: "browser",
            sourcemap: "inline",
            logLevel: "silent",
            plugins: [userPluginResolver],
            nodePaths: [join(root, "node_modules")],
            loader: Object.fromEntries(ASSET_EXTENSIONS.map(ext => [ext, "dataurl"])),
            jsx: "transform",
            jsxFactory: "Vencord.Webpack.Common.React.createElement",
            jsxFragment: "Vencord.Webpack.Common.React.Fragment",
            external: ["@api/*", "@utils/*", "@components/*", "@shared/*", "@webpack", "@webpack/*", "@vencord/*", "@user-plugin/internal", "ts-pattern"],
            define: {
                IS_DEV: String(IS_DEV),
                IS_DISCORD_DESKTOP: String(IS_DISCORD_DESKTOP),
                IS_VESKTOP: String(IS_VESKTOP),
                IS_EQUIBOP: String(IS_EQUIBOP),
                IS_STANDALONE: String(IS_STANDALONE),
                IS_UPDATER_DISABLED: String(IS_UPDATER_DISABLED),
                IS_WEB: "false",
                IS_EXTENSION: "false",
                IS_USERSCRIPT: "false",
                IS_REPORTER: "false",
                VERSION: JSON.stringify(VERSION)
            }
        });

        return { id, approved: true, code: outputFiles[0].text };
    } catch (e) {
        if (isPackage && existsSync(prebuilt)) return { id, approved: true, code: readFileSync(prebuilt, "utf-8"), prebuilt: true };

        return { id, approved: true, error: e instanceof Error ? e.message : String(e) };
    }
}

let cache: UserPluginBundle[] | null = null;
const built = new Map<string, { signature: string; bundle: UserPluginBundle; }>();

function signature(path: string): string {
    const stat = statSync(path);
    if (!stat.isDirectory()) return `${stat.mtimeMs}:${stat.size}`;

    return readdirSync(path)
        .filter(name => name !== "node_modules")
        .map(name => `${name}:${signature(join(path, name))}`)
        .join("|");
}

export const getUserPlugins = () => cache;

const ASSET_TYPES = ASSET_EXTENSIONS.map(ext => `declare module "*${ext}" {\n    const src: string;\n    export default src;\n}`).join("\n\n");

function writeIfChanged(path: string, content: string) {
    if (!existsSync(path) || readFileSync(path, "utf-8") !== content) writeFileSync(path, content);
}

function writeEditorFiles() {
    const root = findRoot()?.replaceAll("\\", "/");
    if (!root || !existsSync(join(root, "src", "api"))) return;

    const paths = {
        "@main/*": [`${root}/src/main/*`],
        "@api/*": [`${root}/src/api/*`],
        "@components/*": [`${root}/src/components/*`],
        "@debug/*": [`${root}/src/debug/*`],
        "@utils/*": [`${root}/src/utils/*`],
        "@plugins/*": [`${root}/src/plugins/*`],
        "@shared/*": [`${root}/src/shared/*`],
        "@webpack/common": [`${root}/src/webpack/common`],
        "@webpack/common/*": [`${root}/src/webpack/common/*`],
        "@webpack": [`${root}/src/webpack/webpack`],
        "@webpack/patcher": [`${root}/src/webpack/patchWebpack`],
        "@webpack/wreq.d": [`${root}/src/webpack/wreq.d`],
        "@webpack/types": [`${root}/src/webpack/types`],
        "@equicordplugins/*": [`${root}/src/equicordplugins/*`],
        "*": [`${root}/node_modules/*`]
    };

    const tsconfig = {
        compilerOptions: {
            allowSyntheticDefaultImports: true,
            esModuleInterop: true,
            resolveJsonModule: true,
            skipLibCheck: true,
            allowJs: true,
            lib: ["DOM", "DOM.Iterable", "esnext"],
            module: "esnext",
            moduleResolution: "bundler",
            strict: true,
            noImplicitAny: false,
            noEmit: true,
            target: "ESNEXT",
            jsx: "preserve",
            paths
        },
        include: ["./**/*"]
    };

    const env = ["globals", "modules", "nativeModules"].map(name => `/// <reference path="${root}/src/${name}.d.ts" />`).join("\n");

    writeIfChanged(join(USER_PLUGINS_DIR, "tsconfig.json"), JSON.stringify(tsconfig, null, 4));
    writeIfChanged(join(USER_PLUGINS_DIR, "equicord-env.d.ts"), `${env}\n\n${ASSET_TYPES}\n`);
}

type Approvals = Record<string, string | true>;

const packageHash = (path: string) => sha256(readFileSync(path));
const saveApprovals = (approvals: Approvals) => writeFileSync(APPROVED_FILE, JSON.stringify(approvals));
const readSources = (): Record<string, string> => existsSync(SOURCES_FILE) ? JSON.parse(readFileSync(SOURCES_FILE, "utf-8")) : {};

function loadApprovals(): Approvals {
    if (!existsSync(APPROVED_FILE)) return {};

    const data: unknown = JSON.parse(readFileSync(APPROVED_FILE, "utf-8"));
    if (!Array.isArray(data)) return data as Approvals;

    const approvals: Approvals = {};
    for (const id of data) {
        const file = [`${id}.uplugin`, `${id}.zip`].map(name => join(USER_PLUGINS_DIR, name)).find(existsSync);
        approvals[id] = file ? packageHash(file) : true;
    }

    saveApprovals(approvals);
    return approvals;
}

async function refresh() {
    mkdirSync(USER_PLUGINS_DIR, { recursive: true });
    writeEditorFiles();
    const approvals = loadApprovals();
    const sources = readSources();

    const bundles = await Promise.all(readdirSync(USER_PLUGINS_DIR, { withFileTypes: true }).map(async (file): Promise<UserPluginBundle | null> => {
        if (file.name.startsWith(".")) return null;

        const isZip = /\.(zip|uplugin)$/.test(file.name);
        if (!file.isDirectory() && !isZip) return null;

        const id = isZip ? parse(file.name).name : file.name;
        const path = join(USER_PLUGINS_DIR, file.name);
        const hash = isZip ? packageHash(path) : undefined;
        const approval = approvals[id];
        if (hash ? approval !== hash : approval !== true) {
            return { id, approved: false, manifest: isZip ? readManifest(path) : undefined, fileHash: hash, changed: !!hash && typeof approval === "string", source: sources[id] };
        }

        const current = signature(path);
        const previous = built.get(id);
        if (previous?.signature === current) return previous.bundle;

        let bundle: UserPluginBundle;
        try {
            bundle = await build(id, isZip ? extractZip(path, id) : path, isZip);
        } catch (e) {
            bundle = { id, approved: true, error: e instanceof Error ? e.message : String(e) };
        }

        built.set(id, { signature: current, bundle });
        return bundle;
    })).then(all => all.filter(b => b !== null));

    for (const id of built.keys()) {
        if (!bundles.some(b => b.id === id && b.approved)) built.delete(id);
    }

    cache = bundles;

    return cache;
}

let queue: Promise<unknown> = Promise.resolve();

export function refreshUserPlugins() {
    const run = queue.then(refresh);
    queue = run.then(() => undefined, () => undefined);
    return run;
}

function collectFiles(dir: string, base = "", files: Record<string, Uint8Array> = {}, size = { total: 0 }) {
    for (const entry of readdirSync(join(dir, base), { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;

        const relative = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            collectFiles(dir, relative, files, size);
            continue;
        }

        const data = readFileSync(join(dir, relative));
        size.total += data.length;
        if (size.total > MAX_PACKAGE_SIZE) throw new Error("The plugin is larger than 20 MB, so it cannot be exported.");
        files[relative] = data;
    }

    return files;
}

const showSave = (win: BrowserWindow | null, options: Electron.SaveDialogOptions) => win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options);
const showOpen = (win: BrowserWindow | null, options: Electron.OpenDialogOptions) => win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options);
const packageFilter = { name: "Equicord user plugin", extensions: ["uplugin"] };

export async function exportUserPlugin(win: BrowserWindow | null, id: string, meta: { name: string; description: string; authors: string[]; }): Promise<ExportResult> {
    const bundle = cache?.find(b => b.id === id);
    const folder = [join(USER_PLUGINS_DIR, id), join(CACHE_DIR, id)].find(dir => existsSync(dir) && statSync(dir).isDirectory());
    if (!bundle?.approved || !folder) return { error: "Only approved plugins can be exported." };

    try {
        const files = collectFiles(folder);
        delete files[MANIFEST_FILE];
        if (bundle.code) files[PREBUILT_FILE] = strToU8(bundle.code);

        const manifest: UserPluginManifest = {
            format: 1,
            id,
            name: String(meta.name),
            description: String(meta.description),
            authors: meta.authors.map(String),
            created: new Date().toISOString(),
            hash: hashFiles(files),
            prebuilt: !!bundle.code
        };

        const { canceled, filePath } = await showSave(win, { defaultPath: `${id}${PACKAGE_EXTENSION}`, filters: [packageFilter] });
        if (canceled || !filePath) return { canceled: true };

        writeFileSync(filePath, zipSync({ ...files, [MANIFEST_FILE]: strToU8(JSON.stringify(manifest, null, 4)) }, { level: 6 }));
        return { path: filePath };
    } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
    }
}

export async function importUserPlugin(win: BrowserWindow | null, overwrite: boolean): Promise<ImportResult> {
    const { canceled, filePaths } = await showOpen(win, { properties: ["openFile"], filters: [packageFilter, { name: "Zip", extensions: ["zip"] }] });
    if (canceled || !filePaths[0]) return { canceled: true };

    try {
        const path = filePaths[0];
        if (statSync(path).size > MAX_PACKAGE_SIZE) throw new Error("The file is larger than 20 MB.");

        const data = readFileSync(path);
        const files = unzipSync(data);
        const manifest = files[MANIFEST_FILE] ? JSON.parse(strFromU8(files[MANIFEST_FILE])) as Partial<UserPluginManifest> : undefined;

        if (manifest?.format !== 1 || typeof manifest.id !== "string" || !VALID_ID.test(manifest.id)) throw new Error("This is not a valid Equicord user plugin file.");
        if (manifest.hash !== hashFiles(files)) throw new Error("This plugin file was changed after it was packed, so its integrity check failed.");

        const target = join(USER_PLUGINS_DIR, `${manifest.id}${PACKAGE_EXTENSION}`);
        const taken = [manifest.id, `${manifest.id}.zip`].some(name => existsSync(join(USER_PLUGINS_DIR, name)));
        if (taken) throw new Error(`A folder or zip named ${manifest.id} already exists. Remove or rename it first.`);
        if (existsSync(target) && !overwrite) return { exists: manifest.id };

        writeFileSync(target, data);
        const approvals = loadApprovals();
        delete approvals[manifest.id];
        saveApprovals(approvals);

        return { id: manifest.id };
    } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
    }
}

const GITHUB_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([\w.-]+))?\/?$/;

async function downloadFromGithub(url: string) {
    const match = GITHUB_URL.exec(url.trim());
    if (!match) throw new Error("Use a link like https://github.com/owner/repo");

    const [, owner, repo, branch] = match;
    if (!VALID_ID.test(repo)) throw new Error("This repository name cannot be used as a plugin name.");

    const res = await fetch(`https://codeload.github.com/${owner}/${repo}/zip/${branch ? `refs/heads/${branch}` : "HEAD"}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}. Check that the repository is public and the link is right.`);
    if (Number(res.headers.get("content-length")) > MAX_PACKAGE_SIZE) throw new Error("The download is larger than 20 MB.");

    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length > MAX_PACKAGE_SIZE) throw new Error("The download is larger than 20 MB.");

    return { id: repo, data, files: unzipSync(data) };
}

export async function installUserPluginFromUrl(url: string): Promise<InstallUrlResult> {
    try {
        const { id, data } = await downloadFromGithub(url);

        const taken = [id, `${id}.zip`, `${id}.uplugin`].some(name => existsSync(join(USER_PLUGINS_DIR, name)));
        if (taken) throw new Error(`A plugin named ${id} is already installed. Use the update button instead.`);

        mkdirSync(USER_PLUGINS_DIR, { recursive: true });
        writeFileSync(join(USER_PLUGINS_DIR, `${id}.zip`), data);
        writeFileSync(SOURCES_FILE, JSON.stringify({ ...readSources(), [id]: url.trim() }));

        return { id };
    } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
    }
}

export async function updateUserPlugins(): Promise<UpdateUrlResult> {
    const result: UpdateUrlResult = { updated: [], failed: [] };

    for (const [id, url] of Object.entries(readSources())) {
        const target = join(USER_PLUGINS_DIR, `${id}.zip`);
        if (!existsSync(target)) continue;

        try {
            const { data, files } = await downloadFromGithub(url);
            if (hashFiles(files) === hashFiles(unzipSync(readFileSync(target)))) continue;

            writeFileSync(target, data);
            result.updated.push(id);
        } catch {
            result.failed.push(id);
        }
    }

    return result;
}

export function approveUserPlugin(id: string) {
    const bundle = cache?.find(b => b.id === id);
    if (!bundle || bundle.approved) return cache;

    saveApprovals({ ...loadApprovals(), [id]: bundle.fileHash ?? true });
    return refreshUserPlugins();
}

export const userPluginsReady = refreshUserPlugins();
