interface Message {
    message: string;
    ts: number;
}

/** Messages by the id of the instance which registered them, e.g. `system.adapter.admin.0` */
export interface MessagesByInstance<T extends Message = Message> {
    [adapterInstance: string]: { messages: T[] };
}

/**
 * Remove the instances which are deselected by the user
 *
 * @param instances the messages by instance
 * @param disabledInstances deselected instances without prefix, e.g. `admin.1`
 */
export function removeDisabledInstances<T extends Message>(
    instances: MessagesByInstance<T>,
    disabledInstances: string[] = [],
): MessagesByInstance<T> {
    return Object.fromEntries(
        Object.entries(instances).filter(([id]) => !disabledInstances.includes(id.replace(/^system\.adapter\./, ''))),
    );
}

/**
 * Get a key for every message, to recognize it when the notifications are requested again
 *
 * @param instances the messages by instance
 */
export function getMessageKeys(instances: MessagesByInstance): string[] {
    return Object.entries(instances).flatMap(([id, { messages }]) =>
        messages.map(message => getMessageKey(id, message)),
    );
}

/**
 * Remove the messages with the given keys and all instances without remaining messages
 *
 * @param instances the messages by instance
 * @param keys keys of the messages to remove
 */
export function removeMessages<T extends Message>(
    instances: MessagesByInstance<T>,
    keys: ReadonlySet<string>,
): MessagesByInstance<T> {
    const remaining: MessagesByInstance<T> = {};

    for (const [id, instance] of Object.entries(instances)) {
        const messages = instance.messages.filter(message => !keys.has(getMessageKey(id, message)));

        if (messages.length) {
            remaining[id] = { ...instance, messages };
        }
    }

    return remaining;
}

/**
 * Get the key of a single message
 *
 * @param id id of the instance
 * @param message the message
 */
function getMessageKey(id: string, message: Message): string {
    return JSON.stringify([id, message.ts, message.message]);
}
