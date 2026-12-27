import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import proxyquire from 'proxyquire';
import sinon from 'sinon';

const HOST = 'system.host.test.local';

interface Message {
    message: string;
    ts: number;
    contextData?: Record<string, unknown>;
}

interface SentNotification {
    category: { name: string; instances: Record<string, { messages: Message[] }> };
}

/** Simulates the notification handling of the js-controller and a messenger which needs some time to answer */
class FakeAdapter extends EventEmitter {
    static current: FakeAdapter;

    config: Record<string, unknown> = {
        categories: {},
        fallback: {
            info: { firstAdapter: 'telegram.0', secondAdapter: '' },
            notify: { firstAdapter: 'telegram.0', secondAdapter: '' },
            alert: { firstAdapter: 'telegram.0', secondAdapter: '' },
        },
    };
    log = { debug: (): void => {}, info: (): void => {}, warn: sinon.spy(), error: sinon.spy() };
    /** registered messages by category and instance */
    registered: Record<string, Record<string, { messages: Message[] }>> = {};
    sent: SentNotification[] = [];
    messengerWorks = true;
    offlineHosts: string[] = [];
    hosts = [HOST];

    constructor() {
        super();
        FakeAdapter.current = this;
    }

    setTimeout = (callback: () => void, ms: number): unknown => setTimeout(callback, ms);
    clearTimeout = (timer: NodeJS.Timeout | undefined): void => clearTimeout(timer);
    subscribeForeignStatesAsync = (): Promise<void> => Promise.resolve();
    getStateAsync = (): Promise<null> => Promise.resolve(null);
    getForeignObjectAsync = (): Promise<unknown> => Promise.resolve({ common: { language: 'en' } });
    getObjectViewAsync = (): Promise<unknown> => Promise.resolve({ rows: this.hosts.map(id => ({ id })) });

    register(category: string, instance: string, message: string, contextData?: Record<string, unknown>): void {
        const instances = (this.registered[category] ??= {});
        const { messages } = (instances[`system.adapter.${instance}`] ??= { messages: [] });
        messages.unshift({ message, ts: Date.now(), contextData });
        this.emit('stateChange', `${HOST}.notifications.admin`, {});
    }

    sendToHostAsync(host: string, command: string, message: Record<string, string>): Promise<unknown> {
        if (this.offlineHosts.includes(host)) {
            return new Promise(() => {});
        }

        if (command === 'clearNotifications') {
            if (message.instance) {
                delete this.registered[message.category][message.instance];
            } else {
                delete this.registered[message.category];
            }
            this.emit('stateChange', `${HOST}.notifications.admin`, {});
            return Promise.resolve({ result: 'ok' });
        }

        const categories = Object.fromEntries(
            Object.entries(this.registered)
                .filter(([, instances]) => Object.keys(instances).length)
                .map(([id, instances]) => [
                    id,
                    { instances, name: { en: id }, description: { en: id }, severity: 'notify' },
                ]),
        );
        const result = Object.keys(categories).length
            ? { admin: { categories, name: { en: 'admin' }, description: { en: 'admin' } } }
            : {};

        return Promise.resolve({ result: JSON.parse(JSON.stringify(result)) });
    }

    async sendToAsync(_instance: string, _command: string, notification: SentNotification): Promise<unknown> {
        this.sent.push(notification);
        await new Promise(resolve => setTimeout(resolve, 300));
        return { sent: this.messengerWorks };
    }

    /**
     * Get the texts of a sent notification
     *
     * @param index position of the notification in the order of sending
     */
    getTexts(index: number): string[] {
        return Object.entries(this.sent[index].category.instances).flatMap(([id, { messages }]) =>
            messages.map(({ message }) => `${id.replace('system.adapter.', '')}: ${message}`),
        );
    }
}

describe('notification-manager', () => {
    let clock: sinon.SinonFakeTimers;
    let adapter: FakeAdapter;

    beforeEach(() => {
        clock = sinon.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
        const createAdapter = proxyquire.noCallThru()('./main', {
            '@iobroker/adapter-core': { Adapter: FakeAdapter },
        }) as () => unknown;
        createAdapter();
        adapter = FakeAdapter.current;
    });

    afterEach(() => {
        clock.restore();
    });

    it('sends notifications registered in quick succession only once', async () => {
        for (const text of ['a', 'b', 'c', 'd']) {
            adapter.register('infoNews', 'admin.1', text);
        }
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 1);
        assert.deepEqual(adapter.getTexts(0), ['admin.1: d', 'admin.1: c', 'admin.1: b', 'admin.1: a']);
        assert.deepEqual(adapter.registered, {});
    });

    it('combines the notifications of multiple instances', async () => {
        adapter.register('adapterUpdates', 'admin.0', 'update');
        await clock.tickAsync(40);
        adapter.register('adapterUpdates', 'admin.1', 'update');
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 1);
        assert.deepEqual(adapter.getTexts(0), ['admin.0: update', 'admin.1: update']);
    });

    it('sends every category once', async () => {
        adapter.register('infoNews', 'admin.0', 'info');
        adapter.register('warningNews', 'admin.0', 'warning');
        await clock.tickAsync(30_000);

        assert.deepEqual(
            adapter.sent.map(({ category }) => category.name),
            ['infoNews', 'warningNews'],
        );
        assert.deepEqual(adapter.registered, {});
    });

    it('does not lose or repeat notifications if one is registered while sending', async () => {
        adapter.register('infoNews', 'admin.0', 'first');
        await clock.tickAsync(3_100);
        assert.equal(adapter.sent.length, 1);
        adapter.register('infoNews', 'admin.0', 'second');
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 2);
        assert.deepEqual(adapter.getTexts(0), ['admin.0: first']);
        assert.deepEqual(adapter.getTexts(1), ['admin.0: second']);
        assert.deepEqual(adapter.registered, {});
    });

    it('neither sends nor clears notifications of deselected instances', async () => {
        adapter.config.categories = { admin: { adapterUpdates: { active: true, disabledInstances: ['admin.1'] } } };
        adapter.register('adapterUpdates', 'admin.0', 'update');
        adapter.register('adapterUpdates', 'admin.1', 'update');
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 1);
        assert.deepEqual(adapter.getTexts(0), ['admin.0: update']);
        assert.deepEqual(Object.keys(adapter.registered.adapterUpdates), ['system.adapter.admin.1']);
    });

    it('sends other categories if all instances of one are deselected', async () => {
        adapter.config.categories = { admin: { adapterUpdates: { active: true, disabledInstances: ['admin.1'] } } };
        adapter.register('adapterUpdates', 'admin.1', 'update');
        adapter.register('infoNews', 'admin.1', 'info');
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 1);
        assert.deepEqual(adapter.getTexts(0), ['admin.1: info']);
    });

    it('keeps notifications which could not be sent', async () => {
        adapter.messengerWorks = false;
        adapter.register('infoNews', 'admin.0', 'text');
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 1);
        assert.deepEqual(Object.keys(adapter.registered), ['infoNews']);
    });

    it('handles other hosts if one does not respond', async () => {
        adapter.hosts = ['system.host.offline', HOST];
        adapter.offlineHosts = ['system.host.offline'];
        adapter.emit('ready');
        adapter.register('infoNews', 'admin.0', 'text');
        await clock.tickAsync(30_000);

        assert.equal(adapter.sent.length, 1);
        sinon.assert.calledOnce(adapter.log.warn);
    });

    it('does not send after unload', async () => {
        adapter.register('infoNews', 'admin.0', 'text');
        const callback = sinon.spy();
        adapter.emit('unload', callback);
        await clock.tickAsync(30_000);

        sinon.assert.calledOnce(callback);
        assert.equal(adapter.sent.length, 0);
    });
});
