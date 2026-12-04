/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./UIElements.css";

import { ChatBarButtonMap } from "@api/ChatButtons";
import { MessagePopoverButtonMap } from "@api/MessagePopover";
import { SettingsPluginUiElements, useSettings } from "@api/Settings";
import { Card } from "@components/Card";
import { Heading } from "@components/Heading";
import { PlaceholderIcon } from "@components/Icons";
import { Margins } from "@components/margins";
import { Paragraph } from "@components/Paragraph";
import { Switch } from "@components/Switch";
import { classNameFactory } from "@utils/css";
import { classes } from "@utils/misc";
import { IconComponent } from "@utils/types";
import { checkUserPluginUpdates, importUserPlugin, installUserPluginFromUrl } from "@utils/userPlugins";
import { RenderModalProps } from "@vencord/discord-types";
import { Clickable, Modal, openModal, TextInput, useState } from "@webpack/common";

const cl = classNameFactory("vc-plugin-ui-elements-");

function ArrowCard({ title, description, onClick }: { title: string; description: string; onClick(): void; }) {
    return (
        <Clickable onClick={onClick}>
            <Card className={cl("button")} defaultPadding>
                <div className={cl("button-description")}>
                    <Paragraph size="md" weight="semibold">
                        {title}
                    </Paragraph>
                    <Paragraph size="xs">
                        {description}
                    </Paragraph>
                </div>
                <svg
                    className={cl("button-arrow")}
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                >
                    <path fill="currentColor" d="M9.3 5.3a1 1 0 0 0 0 1.4l5.29 5.3-5.3 5.3a1 1 0 1 0 1.42 1.4l6-6a1 1 0 0 0 0-1.4l-6-6a1 1 0 0 0-1.42 0Z" />
                </svg>
            </Card>
        </Clickable>
    );
}

export function UIElementsButton() {
    return (
        <ArrowCard
            title="Manage plugin UI elements"
            description="Allows you to hide buttons you don't like"
            onClick={() => openModal(modalProps => <UIElementsModal {...modalProps} />)}
        />
    );
}

export function ImportPluginButton() {
    return (
        <ArrowCard
            title="Import a plugin"
            description="Pick a .uplugin file from a friend. It still needs your approval before it runs"
            onClick={() => importUserPlugin()}
        />
    );
}

function GithubModal(props: RenderModalProps) {
    const [url, setUrl] = useState("");
    const [busy, setBusy] = useState(false);

    async function install() {
        setBusy(true);
        if (await installUserPluginFromUrl(url)) props.onClose();
        else setBusy(false);
    }

    return (
        <Modal
            {...props}
            size="md"
            title="Install from GitHub"
            subtitle="Paste the link of a public repository. The plugin is downloaded but does not run until you approve it."
            actions={[
                { text: "Download", variant: "primary", loading: busy, disabled: !url.trim(), onClick: install },
                { text: "Cancel", variant: "secondary", onClick: props.onClose }
            ]}
        >
            <TextInput value={url} onChange={setUrl} placeholder="https://github.com/owner/repo" autoFocus />
        </Modal>
    );
}

export function GithubPluginButton() {
    return (
        <ArrowCard
            title="Install from GitHub"
            description="Download a plugin from a public repository. You approve it before it runs"
            onClick={() => openModal(modalProps => <GithubModal {...modalProps} />)}
        />
    );
}

export function UpdateUserPluginsButton() {
    return (
        <ArrowCard
            title="Update downloaded plugins"
            description="Checks GitHub for new versions. Updated plugins need your approval again"
            onClick={() => checkUserPluginUpdates()}
        />
    );
}

export function UserPluginsFolderButton() {
    return (
        <ArrowCard
            title="Open user plugins folder"
            description="Drop a plugin folder or a zip there, then approve it in the list below"
            onClick={() => VencordNative.userPlugins.openFolder()}
        />
    );
}

function Section(props: {
    title: string;
    description: string;
    settings: SettingsPluginUiElements;
    buttonMap: Map<string, { icon: IconComponent; }>;
}) {
    const { buttonMap, description, title, settings } = props;

    const switches = Array.from(buttonMap, ([name, { icon }]) => {
        const Icon = icon ?? PlaceholderIcon;
        return (
            <Paragraph size="md" weight="semibold" key={name} className={cl("switches-row")}>
                <Icon height={20} width={20} />
                {name}
                <Switch
                    checked={settings[name]?.enabled ?? true}
                    onChange={v => {
                        settings[name] ??= {} as any;
                        settings[name].enabled = v;
                    }}
                />
            </Paragraph>
        );
    });

    return (
        <section>
            <Heading tag="h3" className={Margins.bottom8}>{title}</Heading>
            <Paragraph size="sm" className={classes(Margins.top8, Margins.bottom20, cl("description"))}>{description}</Paragraph>

            <div className={cl("switches")}>
                {switches.length === 0 && (
                    <Paragraph weight="medium" className={cl("switches-row")} style={{ color: "var(--text-muted)" }}>
                        Buttons of enabled plugins will appear here.
                    </Paragraph>
                )}
                {switches}
            </div>
        </section>
    );
}

function UIElementsModal(props: RenderModalProps) {
    const { uiElements } = useSettings(["uiElements.*"]);

    return (
        <Modal {...props} size="md" title="Manage plugin UI elements">
            <div className={cl("modal-content")}>
                <Section
                    title="Chatbar Buttons"
                    description="These are the buttons on the right side of the chat input bar"
                    buttonMap={ChatBarButtonMap}
                    settings={uiElements.chatBarButtons}
                />
                <Section
                    title="Message Popover Buttons"
                    description="These are the floating buttons on the right when you hover over a message"
                    buttonMap={MessagePopoverButtonMap}
                    settings={uiElements.messagePopoverButtons}
                />
            </div>
        </Modal>
    );
}
