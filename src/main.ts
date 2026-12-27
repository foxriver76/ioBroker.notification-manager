import * as utils from '@iobroker/adapter-core';
import fs from 'node:fs';
import { HostQueue } from './lib/hostQueue';
import { getMessageKeys, removeDisabledInstances, removeMessages } from './lib/instances';

interface GetNotificationsResponse {
    result: NotificationsObject;
}

type HostId = ioBroker.ObjectIDs.Host;

type Severity = 'alert' | 'info' | 'notify';

interface NotificationCategory {
    instances: {
        [adapterInstance: string]: {
            messages: NotificationInstanceMessage[];
        };
    };
    /** i18n description of category */
    description: Record<string, string>;
    /** i18n name of category */
    name: Record<string, string>;
    severity: Severity;
}

/** Notifications category where i18n objects are already translated */
interface LocalizedNotificationCategory extends Omit<NotificationCategory, 'description' | 'name'> {
    description: string;
    name: string;
}

interface NotificationScope {
    /** i18n description of scope */
    description: Record<string, string>;
    /** i18n name of scope */
    name: Record<string, string>;
    categories: {
        [category: string]: NotificationCategory;
    };
}

/** Notifications scope where i18n objects are already translated */
interface LocalizedNotificationScope extends Omit<NotificationScope, 'description' | 'name'> {
    description: string;
    name: string;
}

interface NotificationsObject {
    [scope: string]: NotificationScope;
}

interface NotificationInstanceMessage {
    message: string;
    ts: number;
    contextData?: Record<string, unknown>;
}

interface SendNotificationsOptions {
    /** hostname system.host.xy */
    host: HostId;
    /** the received notifications from controller */
    notifications: NotificationsObject;
}

interface FindInstanceOptions {
    /** id of the scope */
    scopeId: string;
    /** id of the category */
    categoryId: string;
    /** Severity of this category */
    severity: Severity;
}

interface CategoryActiveCheckOptions {
    /** id of the scope */
    scopeId: string;
    /** id of the category */
    categoryId: string;
}

interface CacheCheckOptions extends CategoryActiveCheckOptions {
    /** The notification category */
    category: NotificationCategory;
}

interface ClearSentOptions extends CategoryActiveCheckOptions {
    /** hostname system.host.xy */
    host: HostId;
}

interface ResponsibleInstances {
    firstAdapter: {
        /** highest priority adapter instance */
        main?: string;
        /** second priority adapter instance */
        fallback: string;
    };
    secondAdapter: {
        /** Fallback instance for the first instance */
        main?: string;
        /** Fallback instance for the second instance */
        fallback: string;
    };
}

interface LocalizedNotification {
    /** host where the notification belongs too */
    host: string;
    /** The localized scope of the notification */
    scope: Omit<LocalizedNotificationScope, 'categories'>;
    /** The localized category of the notification */
    category: LocalizedNotificationCategory;
}

interface CachedEntry {
    /** Scope of the already sent entry */
    scopeId: string;
    /** Category of the already sent entry */
    categoryId: string;
    /** Timestamp of the already sent entry */
    ts: number;
}

class NotificationManager extends utils.Adapter {
    /** Timeout to wait for response by instances on sendTo */
    private readonly SEND_TO_TIMEOUT = 5_000;
    /** The supported categories for messages sent by the user */
    private readonly SUPPORTED_USER_CATEGORIES = ['notify', 'info', 'alert'] as const;
    /** The scope used for messages sent by the user */
    private readonly USER_SCOPE = 'user';
    /** Delete cache of already sent notifications after 30 days */
    private readonly CACHE_DELETION_TIME = 30 * 86_400_000;
    /** Collect notifications for this time, to send those registered in quick succession only once */
    private readonly COLLECT_TIME = 3_000;
    /** Timeout to wait for response by a host */
    private readonly HOST_TIMEOUT = 10_000;
    /** Handles one host after another */
    private readonly queue = new HostQueue<HostId, ioBroker.Timeout | undefined>({
        collectTime: this.COLLECT_TIME,
        handle: host => this.handleNotifications(host),
        onError: (host, e) => this.log.warn(`Could not handle notifications of "${host}": ${e.message}`),
        setTimer: (callback, ms) => this.setTimeout(callback, ms),
        clearTimer: timer => this.clearTimeout(timer),
    });
    /** Keys of messages which are sent but not cleared yet, by host, scope and category */
    private readonly sentMessages = new Map<string, Set<string>>();

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'notification-manager',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
    }

    /**
     * Listen to messages from frontend
     *
     * @param obj the message object
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        switch (obj.command) {
            case 'getCategories':
                await this.handleGetCategoriesMessage(obj);
                break;
            case 'getSupportedMessengers':
                await this.handleGetSupportedMessengersMessage(obj);
                break;
            case 'sendTestMessage':
                await this.handleSendTestMessageMessage(obj);
                break;
            case 'registerUserNotification':
                await this.handleRegisterUserNotificationMessage(obj);
                break;
            default:
                this.log.warn(`Unsupported message received "${obj.command}"`);
        }
    }

    /**
     * Handle a `registerUserNotification` message, which is used to register a notification by the user itself
     *
     * @param obj the ioBroker message
     */
    private async handleRegisterUserNotificationMessage(obj: ioBroker.Message): Promise<void> {
        if (typeof obj.message !== 'object') {
            return;
        }

        const { category, message } = obj.message;

        if (!this.SUPPORTED_USER_CATEGORIES.includes(category)) {
            this.sendTo(
                obj.from,
                obj.command,
                {
                    success: false,
                    error: `Unsupported category "${category}", please use one of "${this.SUPPORTED_USER_CATEGORIES.join(
                        ', ',
                    )}"`,
                },
                obj.callback,
            );
        }

        await this.registerNotification(this.USER_SCOPE, category, message);
        this.sendTo(obj.from, obj.command, { success: true }, obj.callback);
    }

    /**
     * Handle a `sendTestMessage` message used to send a test message by registering a notification
     *
     * @param obj the ioBroker message
     */
    private async handleSendTestMessageMessage(obj: ioBroker.Message): Promise<void> {
        if (typeof obj.message !== 'object') {
            return;
        }

        const { scopeId, category } = obj.message;
        this.log.info(`Send test message for scope "${scopeId}" and category "${category}"`);
        await this.registerNotification(scopeId, category, 'Test notification from notification-manager');
        this.sendTo(obj.from, obj.command, { ack: true }, obj.callback);
    }

    /**
     * Handle a `getSupportedMessengers` message used to determine all supported messaging adapters
     *
     * @param obj the ioBroker message
     */
    private async handleGetSupportedMessengersMessage(obj: ioBroker.Message): Promise<void> {
        const res = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.',
            endkey: 'system.adapter.\u9999',
        });

        const instances = res.rows
            .filter(row => row.value?.common.supportedMessages?.notifications)
            .map(obj => obj.id.substring('system.adapter.'.length));

        this.sendTo(obj.from, obj.command, { instances }, obj.callback);
    }

    /**
     * Handle a `getCategories` message used to determine all supported notification categories
     *
     * @param obj the ioBroker message
     */
    private async handleGetCategoriesMessage(obj: ioBroker.Message): Promise<void> {
        const ioPackPath = require.resolve('iobroker.js-controller/io-package.json');

        const content = await fs.promises.readFile(ioPackPath, {
            encoding: 'utf-8',
        });

        const ioPack = JSON.parse(content);
        const notifications = ioPack.notifications || [];

        const res = await this.getObjectViewAsync('system', 'adapter', {
            startkey: 'system.adapter.',
            endkey: 'system.adapter.\u9999',
        });

        const instancesRes = await this.getObjectViewAsync('system', 'instance', {
            startkey: 'system.adapter.',
            endkey: 'system.adapter.\u9999',
        });

        const instanceIds = instancesRes.rows.map(row => row.id.substring('system.adapter.'.length));
        /** The instances of the adapter which provides the scope */
        const scopeInstances: Record<string, string[]> = {};

        for (const entry of res.rows) {
            if (entry.value.notifications) {
                notifications.push(...entry.value.notifications);

                const adapterName = entry.id.substring('system.adapter.'.length);
                const instances = instanceIds.filter(id => id.substring(0, id.lastIndexOf('.')) === adapterName);

                for (const { scope } of entry.value.notifications) {
                    scopeInstances[scope] = instances;
                }
            }
        }

        this.sendTo(obj.from, obj.command, { notifications, scopeInstances }, obj.callback);
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {
        this.log.info('Starting notification manager ...');
        await this.subscribeForeignStatesAsync('system.host.*.notifications.*');

        for (const host of await this.getAllHosts()) {
            this.queue.add(host);
        }
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback callback which has to be called after unload handling has finished
     */
    private onUnload(callback: () => void): void {
        try {
            this.queue.stop();
        } finally {
            callback();
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param id id of the changed state
     * @param _state the ioBroker state that has changed
     */
    private onStateChange(id: string, _state: ioBroker.State | null | undefined): void {
        const hostId = this.extractHostFromId(id);
        this.log.debug(`Notification update on "${hostId}" detected`);
        this.queue.add(hostId);
    }

    /**
     * Extract the hostname from a `system.host.hostPart1.maybeHostPart2.maybeHostPartX.notifications.category` id
     *
     * @param id id with structure `system.host.hostPart1.maybeHostPart2.maybeHostPartX.notifications.category`
     */
    private extractHostFromId(id: string): HostId {
        const notificationsId = id.substring(0, id.lastIndexOf('.'));
        const hostId = id.substring(0, notificationsId.lastIndexOf('.'));

        return hostId as HostId;
    }

    /**
     * Checks for existing notifications and handles them according to the configuration
     *
     * @param host name of the host to handle notifications for
     */
    private async handleNotifications(host: HostId): Promise<void> {
        const notifications = await this.requestNotifications(host);
        await this.sendNotifications({ host, notifications });
    }

    /**
     * Request the current notifications of a host
     *
     * @param host name of the host
     */
    private async requestNotifications(host: HostId): Promise<NotificationsObject> {
        this.log.debug(`Request notifications from "${host}"`);

        const { result: notifications } = (await this.requestHost(
            host,
            'getNotifications',
            {},
        )) as unknown as GetNotificationsResponse;

        this.log.debug(`Received notifications from "${host}": ${JSON.stringify(notifications)}`);

        return notifications;
    }

    /**
     * Send a command to a host and wait for the response, rejects if the host does not respond in time.
     * As the hosts are handled one after another, a host which is offline would block all others otherwise.
     *
     * @param host name of the host
     * @param command the command to execute
     * @param message the parameters of the command
     */
    private async requestHost(
        host: string,
        command: string,
        message: Record<string, unknown>,
    ): Promise<ioBroker.Message | undefined> {
        let timer: ioBroker.Timeout | undefined;

        const timeout = new Promise<never>((_resolve, reject) => {
            timer = this.setTimeout(
                () => reject(new Error(`No response to "${command}" within ${this.HOST_TIMEOUT} ms`)),
                this.HOST_TIMEOUT,
            );
        });

        try {
            return await Promise.race([this.sendToHostAsync(host, command, message), timeout]);
        } finally {
            this.clearTimeout(timer);
        }
    }

    /**
     * Get all existing hosts of this installation
     */
    private async getAllHosts(): Promise<HostId[]> {
        const res = await this.getObjectViewAsync('system', 'host', {
            startkey: 'system.host.',
            endkey: 'system.host.\u9999',
        });

        return res.rows.map(host => host.id as HostId);
    }

    /**
     * Find the adapter instances configured for the scope and category
     *
     * @param options scope and category for the instances
     */
    private findResponsibleInstances(options: FindInstanceOptions): ResponsibleInstances {
        const { scopeId, categoryId, severity } = options;

        return {
            firstAdapter: {
                main: this.config.categories[scopeId]?.[categoryId]?.firstAdapter,
                fallback: this.config.fallback[severity].firstAdapter,
            },
            secondAdapter: {
                main: this.config.categories[scopeId]?.[categoryId]?.secondAdapter,
                fallback: this.config.fallback[severity].secondAdapter,
            },
        };
    }

    /**
     * Sends notifications if configured
     *
     * @param options configure hostname and corresponding notifications object
     */
    private async sendNotifications(options: SendNotificationsOptions): Promise<void> {
        const { notifications, host } = options;

        for (const [scopeId, scope] of Object.entries(notifications)) {
            for (const [categoryId, registeredCategory] of Object.entries(scope.categories)) {
                const isActive = this.isCategoryActive({ scopeId, categoryId });

                if (!isActive) {
                    this.log.debug(`Skip notification "${scopeId}.${categoryId}" because user opted-out`);
                    continue;
                }

                const isSuppressed = this.isCategorySuppressed({ scopeId, categoryId });

                if (isSuppressed) {
                    this.log.debug(`Suppress notification "${scopeId}.${categoryId}"`);

                    await this.requestHost(host, 'clearNotifications', {
                        scope: scopeId,
                        category: categoryId,
                    });

                    continue;
                }

                const selectedInstances = removeDisabledInstances(
                    registeredCategory.instances,
                    this.getDisabledInstances({ scopeId, categoryId }),
                );

                if (!Object.keys(selectedInstances).length) {
                    this.log.debug(
                        `Skip notification "${scopeId}.${categoryId}" because user deselected all affected instances`,
                    );
                    continue;
                }

                const sentKey = JSON.stringify([host, scopeId, categoryId]);
                const category: NotificationCategory = {
                    ...registeredCategory,
                    instances: removeMessages(selectedInstances, this.sentMessages.get(sentKey) ?? new Set()),
                };

                if (!Object.keys(category.instances).length) {
                    // everything is sent, but clearing has failed the last time
                    await this.clearSentNotifications({ host, scopeId, categoryId });
                    return;
                }

                const isCached = await this.isNotificationCached({ scopeId, categoryId, category });

                if (isCached) {
                    this.log.debug(
                        `Skip notification for scope "${scopeId}" and category "${categoryId}", because already sent`,
                    );
                    return;
                }

                const { firstAdapter, secondAdapter } = this.findResponsibleInstances({
                    scopeId,
                    categoryId,
                    severity: category.severity,
                });

                for (const configuredAdapter of [firstAdapter, secondAdapter]) {
                    const adapterInstance = configuredAdapter.main || configuredAdapter.fallback;
                    if (!adapterInstance) {
                        continue;
                    }

                    const bareScope: Omit<NotificationScope, 'categories'> = {
                        name: scope.name,
                        description: scope.description,
                    };

                    this.log.info(`Send notification "${scopeId}.${categoryId}" to "${adapterInstance}"`);

                    const localizedNotification: LocalizedNotification = {
                        host,
                        scope: await this.localize(bareScope),
                        category: await this.localize(category),
                    };

                    try {
                        const res = await this.sendToAsync(adapterInstance, 'sendNotification', localizedNotification, {
                            timeout: this.SEND_TO_TIMEOUT,
                        });

                        // @ts-expect-error types are wrong, this is a callback not a new message
                        if (typeof res === 'object' && res.sent) {
                            this.log.info(
                                `Instance ${adapterInstance} successfully handled the notification for "${scopeId}.${categoryId}"`,
                            );

                            const deleteWithContextData = this.shouldDeleteWithContextData({ scopeId, categoryId });

                            const hasContextData = this.hasContextData(category);

                            if (!hasContextData || deleteWithContextData) {
                                this.sentMessages.set(
                                    sentKey,
                                    new Set([
                                        ...(this.sentMessages.get(sentKey) ?? []),
                                        ...getMessageKeys(category.instances),
                                    ]),
                                );
                                await this.clearSentNotifications({ host, scopeId, categoryId });
                                return;
                            }

                            if (hasContextData) {
                                await this.cacheNotification({ scopeId, categoryId, category });
                                await this.updateCache();
                            }

                            return;
                        }
                    } catch (e: any) {
                        this.log.error(
                            `Error appeared while sending notification "${scopeId}.${categoryId}" to "${adapterInstance}": ${e.message}`,
                        );
                    }

                    this.log.error(
                        `Instance ${adapterInstance} could not handle the notification for "${scopeId}.${categoryId}"`,
                    );
                }
            }
        }
    }

    /**
     * Clear the notifications of a category which have been sent.
     * If further ones were registered while sending, nothing is cleared until these are sent too.
     *
     * @param options host, scope and category of the sent notifications
     */
    private async clearSentNotifications(options: ClearSentOptions): Promise<void> {
        const { host, scopeId, categoryId } = options;
        const sentKey = JSON.stringify([host, scopeId, categoryId]);

        const notifications = await this.requestNotifications(host);
        const registeredInstances = notifications[scopeId]?.categories[categoryId]?.instances ?? {};
        const disabledInstances = this.getDisabledInstances({ scopeId, categoryId });
        const selectedInstances = removeDisabledInstances(registeredInstances, disabledInstances);
        const unsentInstances = removeMessages(selectedInstances, this.sentMessages.get(sentKey) ?? new Set());

        if (Object.keys(unsentInstances).length) {
            this.log.debug(`Further notifications for "${scopeId}.${categoryId}" were registered while sending`);
            this.queue.add(host);
            return;
        }

        if (disabledInstances.length) {
            // notifications of deselected instances have not been sent, so these have to stay
            for (const instance of Object.keys(selectedInstances)) {
                await this.requestHost(host, 'clearNotifications', {
                    scope: scopeId,
                    category: categoryId,
                    instance,
                });
            }
        } else {
            await this.requestHost(host, 'clearNotifications', {
                scope: scopeId,
                category: categoryId,
            });
        }

        this.sentMessages.delete(sentKey);
    }

    /**
     * Add the given notification to the cache
     *
     * @param options category and scope information
     */
    private async cacheNotification(options: CacheCheckOptions): Promise<void> {
        const { scopeId, categoryId, category } = options;

        // take the ts any message
        const ts = Object.values(category.instances)[0].messages[0].ts;

        const cacheState = (await this.getStateAsync('cache'))?.val;
        let cache: CachedEntry[] = [];

        if (typeof cacheState === 'string') {
            cache = JSON.parse(cacheState);
        }

        cache.push({ scopeId, categoryId, ts });

        await this.setState('cache', JSON.stringify(cache), true);
    }

    /**
     * Clear old data from cache to prevent growing too large
     * This has the side effect that every `CACHE_DELETION_TIME` the message can be sent again if user hasn't interacted with it until then
     */
    private async updateCache(): Promise<void> {
        const cacheState = (await this.getStateAsync('cache'))?.val;
        let cache: CachedEntry[] = [];

        if (typeof cacheState === 'string') {
            cache = JSON.parse(cacheState);
        }

        cache = cache.filter(cachedEntry => cachedEntry.ts > Date.now() - this.CACHE_DELETION_TIME);
        await this.setState('cache', JSON.stringify(cache), true);
    }

    /**
     * Check if given notification is cached
     *
     * @param options scope and category information
     */
    private async isNotificationCached(options: CacheCheckOptions): Promise<boolean> {
        const { scopeId, category, categoryId } = options;

        const cacheState = (await this.getStateAsync('cache'))?.val;
        let cache: CachedEntry[] = [];

        if (typeof cacheState === 'string') {
            cache = JSON.parse(cacheState);
        }

        for (const cachedEntry of cache) {
            if (cachedEntry.scopeId !== scopeId || cachedEntry.categoryId !== categoryId) {
                continue;
            }

            const alreadySent = Object.values(category.instances).some(instance =>
                instance.messages.some(message => message.ts === cachedEntry.ts),
            );

            if (alreadySent) {
                return true;
            }
        }

        return false;
    }

    /**
     * Check if the category is active or opted out by the user
     *
     * @param options scope and category information
     */
    private isCategoryActive(options: CategoryActiveCheckOptions): boolean {
        const { scopeId, categoryId } = options;
        return this.config.categories[scopeId]?.[categoryId]?.active !== false;
    }

    /**
     * Check if category has contextData
     *
     * @param category the category to check for contextData
     */
    private hasContextData(category: NotificationCategory): boolean {
        return Object.values(category.instances).some(instance =>
            instance.messages.some(message => !!message.contextData),
        );
    }

    /**
     * Check if the category is suppressed and should be cleared
     *
     * @param options scope and category information
     */
    private isCategorySuppressed(options: CategoryActiveCheckOptions): boolean {
        const { scopeId, categoryId } = options;
        return !!this.config.categories[scopeId]?.[categoryId]?.suppress;
    }

    /**
     * Get the instances whose notifications should not be sent for this category
     *
     * @param options scope and category information
     */
    private getDisabledInstances(options: CategoryActiveCheckOptions): string[] {
        const { scopeId, categoryId } = options;

        return this.config.categories[scopeId]?.[categoryId]?.disabledInstances ?? [];
    }

    /**
     * Check if we should clear notification for this category also if it has contextData present
     *
     * @param options scope and category information
     */
    private shouldDeleteWithContextData(options: CategoryActiveCheckOptions): boolean {
        const { scopeId, categoryId } = options;

        return !!this.config.categories[scopeId]?.[categoryId]?.deleteWithContextData;
    }

    /**
     * Transform scope or category to the localized version
     *
     * @param scopeOrCategory a notifications scope or category
     */
    private async localize<T extends Omit<NotificationScope, 'categories'> | NotificationCategory>(
        scopeOrCategory: T,
    ): Promise<T & { name: string; description: string }> {
        const config = await this.getForeignObjectAsync('system.config');

        const lang = config?.common.language || 'en';

        const description = scopeOrCategory.description[lang];
        const name = scopeOrCategory.name[lang];

        return { ...scopeOrCategory, description, name };
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new NotificationManager(options);
} else {
    // otherwise start the instance directly
    (() => new NotificationManager())();
}
