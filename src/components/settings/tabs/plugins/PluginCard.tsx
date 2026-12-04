/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NoticeColors, showNotice } from "@api/Notices";
import { hasAnyVisibleSettings, isPluginEnabled, pluginRequiresRestart, startDependenciesRecursive, startPlugin, stopPlugin } from "@api/PluginManager";
import { Settings } from "@api/Settings";
import { Button } from "@components/Button";
import { CogWheel, InfoIcon } from "@components/Icons";
import { AddonCard } from "@components/settings/AddonCard";
import { classNameFactory } from "@utils/css";
import { Logger } from "@utils/Logger";
import { Plugin } from "@utils/types";
import { exportUserPlugin, getPending, getUserPluginError, isPendingApproval } from "@utils/userPlugins";
import { Alerts, React, showToast } from "@webpack/common";

import { PluginMeta } from "~plugins";

import { openPluginModal } from "./PluginModal";

const logger = new Logger("PluginCard");
const cl = classNameFactory("vc-plugins-");
interface PluginCardProps extends React.HTMLProps<HTMLDivElement> {
    plugin: Plugin;
    disabled?: boolean;
    onRestartNeeded(name: string, key: string): void;
    isNew?: boolean;
    onMouseEnter?: React.MouseEventHandler<HTMLDivElement>;
    onMouseLeave?: React.MouseEventHandler<HTMLDivElement>;
}

export function PluginCard({ plugin, disabled, onRestartNeeded, onMouseEnter, onMouseLeave, isNew }: PluginCardProps) {
    const settings = Settings.plugins[plugin.name];
    const pluginMeta = PluginMeta[plugin.name];
    const isEquicordPlugin = pluginMeta.folderName.startsWith("src/equicordplugins/") ?? false;
    const isVencordPlugin = pluginMeta.folderName.startsWith("src/plugins/") ?? false;
    const isUserPlugin = pluginMeta?.userPlugin ?? false;
    const isModifiedPlugin = plugin.isModified ?? false;

    const isEnabled = () => isPluginEnabled(plugin.name);

    function applyToggle() {
        const wasEnabled = isEnabled();

        // If we're enabling a plugin, make sure all deps are enabled recursively.
        if (!wasEnabled) {
            const { restartNeeded, failures } = startDependenciesRecursive(plugin);

            if (failures.length) {
                logger.error(`Failed to start dependencies for ${plugin.name}: ${failures.join(", ")}`);
                showNotice({
                    message: "Failed to start dependencies: " + failures.join(", "),
                    color: NoticeColors.DANGER
                });

                return;
            }

            if (restartNeeded) {
                // If any dependencies have patches, don't start the plugin yet.
                settings.enabled = true;
                onRestartNeeded(plugin.name, "enabled");
                return;
            }
        }

        // if the plugin requires a restart, don't use stopPlugin/startPlugin. Wait for restart to apply changes.
        if (pluginRequiresRestart(plugin)) {
            settings.enabled = !wasEnabled;
            onRestartNeeded(plugin.name, "enabled");
            return;
        }

        // If the plugin is enabled, but hasn't been started, then we can just toggle it off.
        if (wasEnabled && !plugin.started) {
            settings.enabled = !wasEnabled;
            return;
        }

        const result = wasEnabled ? stopPlugin(plugin) : startPlugin(plugin);

        if (!result) {
            settings.enabled = false;

            const msg = `Error while ${wasEnabled ? "stopping" : "starting"} plugin ${plugin.name}`;
            showToast({ text: msg, variant: "critical", position: "bottom" });

            return;
        }

        settings.enabled = !wasEnabled;
    }

    function toggleEnabled() {
        const failure = getUserPluginError(plugin.name);
        if (failure) {
            return Alerts.show({
                title: `${plugin.name} did not load`,
                body: <pre style={{ whiteSpace: "pre-wrap", userSelect: "text", maxHeight: 320, overflow: "auto" }}>{failure}</pre>,
                confirmText: "Close",
            });
        }

        if (isPendingApproval(plugin.name)) {
            const { manifest, fileHash, source } = getPending(plugin.name) ?? {};

            return Alerts.show({
                title: `Approve ${plugin.name}?`,
                body: (
                    <>
                        <p>This folder has not been approved yet, so its code has not run. Approving it loads the code with full access to your Discord account. Only approve plugins you wrote or fully trust. You do this at your own risk.</p>
                        {(manifest || fileHash || source) && (
                            <ul>
                                {source ? <li>Downloaded from: {source}</li> : null}
                                {fileHash ? <li>File fingerprint: {fileHash.slice(0, 16)}. Approval only covers this exact file.</li> : null}
                                {manifest?.authors?.length ? <li>Packed by: {manifest.authors.join(", ")}</li> : null}
                                {manifest?.description ? <li>Description: {manifest.description}</li> : null}
                                {manifest?.created ? <li>Packed on: {new Date(manifest.created).toLocaleString()}</li> : null}
                            </ul>
                        )}
                    </>
                ),
                confirmText: "Approve and load",
                cancelText: "Cancel",
                onConfirm: () => VencordNative.userPlugins.approve(plugin.name)
            });
        }

        if (!isUserPlugin || isEnabled()) return applyToggle();

        Alerts.show({
            title: `Enable ${plugin.name}?`,
            body: "User plugins are not reviewed by Equicord and run with full access to your Discord account. Only enable plugins you wrote or fully trust. You use this at your own risk.",
            confirmText: "I understand, enable",
            cancelText: "Cancel",
            onConfirm: applyToggle
        });
    }

    const pluginInfo = [
        {
            condition: isModifiedPlugin,
            src: "https://equicord.org/assets/icons/equicord/modified.png",
            alt: "Modified",
            title: "Modified Vencord Plugin"
        },
        {
            condition: isEquicordPlugin,
            src: "https://equicord.org/assets/favicon.png",
            alt: "Equicord",
            title: "Equicord Plugin"
        },
        {
            condition: isVencordPlugin,
            src: "https://equicord.org/assets/icons/vencord/icon-light.png",
            alt: "Vencord",
            title: "Vencord Plugin"
        },
        {
            condition: isUserPlugin,
            src: "https://equicord.org/assets/icons/misc/userplugin.png",
            alt: "User",
            title: "User Plugin"
        }
    ];

    const pluginDetails = pluginInfo.find(p => p.condition);

    const sourceBadge = pluginDetails ? (
        <img
            src={pluginDetails.src}
            alt={pluginDetails.alt}
            className={cl("source")}
        />
    ) : null;

    const tooltip = pluginDetails?.title || "Unknown Plugin";

    return (
        <AddonCard
            name={plugin.name}
            sourceBadge={sourceBadge}
            tooltip={tooltip}
            description={plugin.description}
            isNew={isNew}
            enabled={isEnabled()}
            setEnabled={toggleEnabled}
            disabled={disabled}
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            footer={isUserPlugin && !isPendingApproval(plugin.name) && !getUserPluginError(plugin.name) ? <Button size="small" variant="secondary" onClick={() => exportUserPlugin(plugin)}>Export .uplugin</Button> : undefined}
            infoButton={
                <button
                    role="switch"
                    onClick={() => openPluginModal(plugin, onRestartNeeded)}
                    className={cl("info-button")}
                >
                    {hasAnyVisibleSettings(plugin)
                        ? <CogWheel className={cl("info-icon")} />
                        : <InfoIcon className={cl("info-icon")} />
                    }
                </button>
            } />
    );
}
