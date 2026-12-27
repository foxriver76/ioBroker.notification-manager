interface HostQueueOptions<Host extends string, Timer> {
    /** Time in ms to collect further changes of a host before it is handled */
    collectTime: number;
    /** Handles the notifications of one host */
    handle: (host: Host) => Promise<void>;
    /** Called if handling a host failed */
    onError: (host: Host, error: Error) => void;
    /** Starts a timer, e.g. the one of the adapter */
    setTimer: (callback: () => void, ms: number) => Timer;
    /** Stops a timer */
    clearTimer: (timer: Timer) => void;
}

/**
 * Collects changes of hosts for a short time and handles the hosts strictly one after another.
 *
 * Without it, every single change starts its own run, and all of them see (and send) the same notifications,
 * because these are only cleared after the messenger has confirmed them.
 */
export class HostQueue<Host extends string, Timer> {
    private readonly options: HostQueueOptions<Host, Timer>;
    /** Hosts with changes which are currently collected */
    private readonly timers = new Map<Host, Timer>();
    /** Resolves as soon as all hosts handed over so far are handled */
    private running: Promise<void> = Promise.resolve();
    private stopped = false;

    /**
     * @param options the collect time and the callbacks
     */
    constructor(options: HostQueueOptions<Host, Timer>) {
        this.options = options;
    }

    /**
     * Handle the host after the collect time, further calls until then are combined
     *
     * @param host the host with changed notifications
     */
    add(host: Host): void {
        // The first change starts the timer and later ones do not extend it, so a busy host is never postponed forever
        if (this.stopped || this.timers.has(host)) {
            return;
        }

        const timer = this.options.setTimer(() => {
            this.timers.delete(host);
            this.running = this.running.then(() => this.run(host));
        }, this.options.collectTime);

        this.timers.set(host, timer);
    }

    /**
     * Stop all timers and do not start further runs
     */
    stop(): void {
        this.stopped = true;

        for (const timer of this.timers.values()) {
            this.options.clearTimer(timer);
        }

        this.timers.clear();
    }

    /**
     * Handle a single host, never rejects so that the queue continues with the next one
     *
     * @param host the host to handle
     */
    private async run(host: Host): Promise<void> {
        if (this.stopped) {
            return;
        }

        try {
            await this.options.handle(host);
        } catch (e) {
            // running requests are aborted on stop, this is not an error
            if (this.stopped) {
                return;
            }

            this.options.onError(host, e instanceof Error ? e : new Error(String(e)));
        }
    }
}
