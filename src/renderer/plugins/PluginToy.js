/*
	PluginToy.js
	------------

	The trusted, in-renderer half of a plugin: a Toy subclass that acts as the
	BROKER between the app and the plugin's sandboxed widget/headless code.

	One PluginToy instance exists per enabled plugin (created by the renderer
	PluginManager, not listed in ToysData). Because the existing Toy machinery
	leans on STATIC class fields (slug, name, widgetComponents, ...) and every
	plugin needs different values, we don't instantiate PluginToy directly.
	Instead `makePluginToyClass(manifest)` mints a per-plugin SUBCLASS with those
	statics filled from the manifest - so `toysData.asObject[slug].widgetComponents`
	and friends work for plugins exactly as they do for built-ins.

	Responsibilities:
	  - build settings (from manifest.settings schema) and commands
	    (from manifest.commands) so they slot into the normal config UI + DB
	  - expose a permission-gated `request()` the widget host calls for every
	    capability (points, chat, users, assets, obs). THIS is the single
	    enforcement point - the iframe is never trusted.
	  - bridge chat commands to the plugin via a token'd accept/reject handshake
	  - emit broker events (command / chat / obs) that hosts relay into iframes

	NOTE: render `state` and `settings` reads are handled by PluginWidgetHost
	inside the plugin's own namespace and never reach this broker - they need
	no permission (see protocol.REQUEST_PERMS).
*/

// vue
import { ref, shallowRef } from 'vue';
import { assignPluginCommandWords } from '../scripts/commandLookup';

// lib
// short correlation id without pulling in `uuid` (Node-crypto warning in browser)
function uuidv4() {
	if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
	return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// our app
import Toy from '../toys/Toy';
import PluginWidgetHost from './PluginWidgetHost.vue';
import { REQUEST_PERMS, OPEN_REQUESTS } from './protocol';
import { effectivePerms } from './pluginPerms';

// how long to wait for a plugin to accept/reject a command before we auto-reject
const COMMAND_ACK_TIMEOUT_MS = 15 * 1000;

// CT.toyCommands.run (see _runToyCommand): how long to wait for the other
// toy to accept/reject, and a cap on how fast one plugin may trigger commands
const RUN_ANSWER_TIMEOUT_MS = 10 * 1000;
const RUN_RATE_WINDOW_MS = 10 * 1000;
const RUN_RATE_MAX = 30;
const RUN_PARAMS_MAX_LEN = 200;

// minimum gap between 'session' broker events (see _emitSessionThrottled)
const SESSION_EVENT_MS = 2000;

// Omni turns (see PluginToy._omniTurn)
const OMNI_DEFAULT_HOLD_MS = 60 * 1000;
const OMNI_MAX_HOLD_MS = 120 * 1000;
const OMNI_MAX_WAITING = 50;
const OMNI_POLL_MS = 250;


export default class PluginToy extends Toy {

	/**
	 * @param {import('../scripts/ToyManager').ToyManager} toyManager
	 */
	constructor(toyManager) {

		// NOTE: super() runs Toy's constructor, which calls this.initSettings()
		// and this.buildCommands() below. Those read `this.constructor.manifest`,
		// which the factory set as a static - available because `this.constructor`
		// resolves to the minted subclass even during super().
		super(toyManager);

		/** @type {Object} the plugin manifest backing this instance */
		this.manifest = this.constructor.manifest;

		// The permissions actually in force = the user-GRANTED set (consent),
		// falling back to the manifest set for grandfathered legacy installs.
		// So a denied permission really is denied at the broker.
		this._perms = new Set(effectivePerms(this.manifest.slug, this.manifest.permissions));

		// broker event listeners: name -> Set<fn>
		this._brokerListeners = new Map();

		// Omni turns (see _omniTurn): waiting requests + the one being shown
		this._omniQueue = [];
		this._omniHolder = null;
		this._omniPoll = null;
		this._omniSeq = 0;

		// outstanding command handshakes keyed by token
		this._pendingHandshakes = new Map();
		this._handshakeTimers = new Map();

		// If the plugin wants to see chat, subscribe ONCE here and re-emit as a
		// broker event. Gated by perm so an ungranted plugin's host can subscribe
		// freely but will simply never receive anything.
		this._onChat = null;
		if (this._perms.has('chat:read')) {
			this._onChat = (chats) => {
				for (const c of chats)
					this._emitBroker('chat', this._sanitizeChat(c));
			};
			this.chatToysApp.chatProcessor.onNewChats(this._onChat);
		}

		// Stream-session change notifications (new chatter / new stream /
		// live state), throttled: with a busy chat new chatters arrive many
		// times a second, and every event is relayed to OBS pages. Plugins
		// re-fetch with CT.session.get() when notified.
		this._offSession = null;
		this._sessionTimer = null;
		this._sessionPending = null;
		const session = this.chatToysApp.streamSession;
		if (this._perms.has('session:read') && session && typeof session.onChange === 'function') {
			this._offSession = session.onChange((detail) => this._emitSessionThrottled(detail));
		}
	}


	/**
	 * Emit a 'session' broker event at most once per SESSION_EVENT_MS
	 * (leading + trailing, so the latest state always goes out).
	 *
	 * @param {Object} detail - { id, chatterCount, live }
	 */
	_emitSessionThrottled(detail) {
		this._sessionPending = detail;
		if (this._sessionTimer)
			return;
		this._emitBroker('session', detail);
		this._sessionPending = null;
		this._sessionTimer = setTimeout(() => {
			this._sessionTimer = null;
			if (this._sessionPending) {
				const d = this._sessionPending;
				this._sessionPending = null;
				this._emitSessionThrottled(d);
			}
		}, SESSION_EVENT_MS);
	}


	/**
	 * Build the reactive settings block from the manifest's declarative schema,
	 * plus one persisted box ref per declared widget (so layout positions save).
	 */
	initSettings() {

		const manifest = this.constructor.manifest;
		const block = {};

		// schema-driven fields
		for (const field of (manifest.settings || [])) {

			const def = field.default;

			// arrays/objects need a shallowRef so deep replacement stays reactive
			const isContainer = (field.type === 'array' || (def !== null && typeof def === 'object'));
			block[field.key] = isContainer ? shallowRef(def ?? (field.type === 'array' ? [] : {})) : ref(def);
		}

		// one box per widget (mirrors how built-ins store their widget box)
		for (const w of (manifest.widgets || [])) {
			block[w.key] = shallowRef(w.defaultBox || { x: 100, y: 100, width: 200, height: 200 });
		}

		this.buildSettingsBlock(block);
	}


	/**
	 * Build commands from the manifest. Runs when the plugin is added (its
	 * Toy is constructed). A command seen for the first time gets its default
	 * word unless a RUNNING toy already uses it, in which case it gets a free
	 * one (join -> join2) - toys that aren't running don't count, since they
	 * can't answer anyway. After that the saved command (and any rename by the
	 * user) wins; widgets learn the real word via CT.commands.
	 */
	buildCommands() {

		const manifest = this.constructor.manifest;
		const saved = (this.chatToysApp.commands && this.chatToysApp.commands.value) || {};
		const words = assignPluginCommandWords(
			manifest.commands || [],
			manifest.slug,
			saved,
			this.chatToysApp.enabledToys?.value || []);

		super.buildCommands((manifest.commands || []).map(c => {

			const slug = `${manifest.slug}__${c.key}`;
			const word = words[c.key];
			if (!(slug in saved) && word !== c.default)
				console.warn(`[PluginToy] "${manifest.slug}": using !${word} for "${c.key}" (default !${c.default})`);

			return {
				command: word,
				slug,
				description: c.description,
				userDesc: c.userDesc,
				params: c.params || [],
				cost: c.cost ?? 0,
				coolDown: c.coolDown ?? 0,
				groupCoolDown: c.groupCoolDown ?? 0,
			};
		}));
	}


	// =====================================================================
	// Command bridge (app command system -> plugin -> accept/reject)
	// =====================================================================

	/**
	 * A chat command for this plugin fired. We can't run the plugin's logic here
	 * (it lives in the sandboxed widget), so we hand the command across the
	 * bridge with a token and hold the handshake until the plugin acks. The
	 * widget's CT.onCommand(...).accept()/reject() drives resolveCommandAck().
	 *
	 * @param {string} commandSlug - full slug, e.g. 'coinflip__flip'
	 * @param {Object} msg - the chat message
	 * @param {Object} user - the invoking user
	 * @param {Array<string>} params - parsed params
	 * @param {Object} handshake - { accept, reject } from CommandProcessor
	 */
	onCommand(commandSlug, msg, user, params, handshake) {

		if (!this._perms.has('commands:hook')) {
			handshake.reject('Plugin lacks commands:hook permission');
			return;
		}

		const token = uuidv4();
		this._pendingHandshakes.set(token, handshake);

		// auto-reject if the plugin never answers (widget closed, crashed, etc.)
		const timer = window.setElectronTimeout(() => {
			this._handshakeTimers.delete(token);
			const hs = this._pendingHandshakes.get(token);
			if (hs) {
				this._pendingHandshakes.delete(token);
				hs.reject('Plugin did not respond');
			}
		}, COMMAND_ACK_TIMEOUT_MS);
		this._handshakeTimers.set(token, timer);

		// bare command key for author ergonomics ('flip', not 'coinflip__flip')
		const command = commandSlug.startsWith(`${this.manifest.slug}__`)
			? commandSlug.slice(this.manifest.slug.length + 2)
			: commandSlug;

		// Build the user object the plugin sees. The DB-usable id is the
		// message's authorUniqueID (what window.ytctDB keys on), NOT the `user`
		// param (which may be a not-yet-persisted dummy). points.* calls from
		// the plugin pass user.id straight back to the broker.
		this._emitBroker('command', {
			token,
			command,
			user: {
				id: msg.authorUniqueID ?? null,
				displayName: msg.author ?? (user && (user.display_name ?? user.displayName)) ?? null,
				avatar: this._avatarUrl(msg.authorPFPUrl),
				avatarOriginal: msg.authorPFPUrl ?? null,
				points: (user && (user.points ?? 0)) || 0,
			},
			params,
		});
	}


	/**
	 * Resolve a pending command handshake from a plugin's accept/reject ack.
	 * Idempotent - a second ack for the same token is ignored.
	 *
	 * @param {string} token - the token issued in onCommand
	 * @param {boolean} ok - true to accept (deduct points), false to reject
	 * @param {string} [reason] - optional rejection reason
	 */
	resolveCommandAck(token, ok, reason) {

		const hs = this._pendingHandshakes.get(token);
		if (!hs) return;

		this._pendingHandshakes.delete(token);

		const timer = this._handshakeTimers.get(token);
		if (timer) {
			window.clearElectronTimeout(timer);
			this._handshakeTimers.delete(token);
		}

		if (ok)
			hs.accept();
		else
			hs.reject(reason || 'Rejected by plugin');
	}


	// =====================================================================
	// Options-page actions (manifest "actions" buttons)
	// =====================================================================

	/**
	 * The manifest's declared actions, cleaned up: only entries with a key.
	 *
	 * @returns {Array<Object>} [{ key, label, desc, icon, confirm, danger }]
	 */
	get pluginActions() {
		const list = Array.isArray(this.manifest?.actions) ? this.manifest.actions : [];
		return list.filter((a) => a && typeof a.key === 'string' && a.key !== '');
	}


	/**
	 * Run one of the plugin's manifest actions: the streamer clicked its
	 * button on the options page. The plugin hears it as CT.onAction. Only
	 * declared keys are sent, so nothing else can be triggered this way.
	 *
	 * @param {string} key - the manifest action key
	 * @returns {boolean} true if the action exists and was sent
	 */
	runAction(key) {
		if (!this.pluginActions.some((a) => a.key === key)) {
			console.warn(`[PluginToy:${this.manifest.slug}] unknown action "${key}"`);
			return false;
		}
		this._emitBroker('action', { action: key, at: Date.now() });
		return true;
	}


	// =====================================================================
	// Broker event bus (PluginWidgetHost subscribes; we push)
	// =====================================================================

	/**
	 * Subscribe a host to a broker event ('command' | 'chat' | 'obs' | 'session' | 'action').
	 *
	 * @param {string} name
	 * @param {Function} fn
	 * @returns {Function} unsubscribe
	 */
	onBroker(name, fn) {
		if (!this._brokerListeners.has(name))
			this._brokerListeners.set(name, new Set());
		this._brokerListeners.get(name).add(fn);
		return () => {
			const set = this._brokerListeners.get(name);
			if (set) set.delete(fn);
		};
	}


	/**
	 * Emit a broker event to all subscribed hosts.
	 *
	 * @param {string} name
	 * @param {*} detail
	 */
	_emitBroker(name, detail) {
		const set = this._brokerListeners.get(name);
		if (!set) return;
		for (const fn of set) {
			try { fn(detail); }
			catch (e) { console.error(`[PluginToy:${this.manifest.slug}] broker listener "${name}" threw`, e); }
		}
	}


	// =====================================================================
	// Capability requests (THE permission gate)
	// =====================================================================

	/**
	 * Handle a brokered capability request from the widget host. Every request
	 * passes through here and is rejected unless its type maps to a granted
	 * permission. Adding a capability = add a case AND a REQUEST_PERMS entry.
	 *
	 * @param {string} type - e.g. 'points.adjust'
	 * @param {Object} [payload] - method args
	 * @returns {Promise<*>} the result (rejects on denial/failure)
	 */
	async request(type, payload = {}) {

		// no-permission requests (own pacing only)
		if (OPEN_REQUESTS.has(type)) {
			if (type === 'omni.turn') return this._omniTurn(payload);
			if (type === 'omni.done') return this._omniDone(payload);
		}

		// deny-unknown + permission check
		const needed = REQUEST_PERMS[type];
		if (!needed)
			throw new Error(`Unknown or unpermitted request "${type}"`);
		if (!this._perms.has(needed))
			throw new Error(`Permission denied: "${type}" requires ${needed}`);

		switch (type) {

			case 'points.get': {
				const u = window.ytctDB.getUser(payload.user);
				return u ? u.points : 0;
			}

			case 'points.adjust': {
				const delta = Number(payload.delta) || 0;
				window.ytctDB.updateUser(payload.user, { relativePoints: delta });
				const u = window.ytctDB.getUser(payload.user);
				return u ? u.points : 0;
			}

			case 'points.set': {
				const target = Number(payload.amount) || 0;
				const current = window.ytctDB.getUser(payload.user)?.points || 0;
				window.ytctDB.updateUser(payload.user, { relativePoints: target - current });
				return target;
			}

			case 'users.get':
				return this._sanitizeUser(window.ytctDB.getUser(payload.user));

			case 'chat.send':
				// V1: surface as an on-screen system message via the app logger.
				// (Sending to the real Twitch/YT chat needs auth scopes - later.)
				this.chatToysApp.log.msg(String(payload.text ?? ''));
				return true;

			case 'assets.url':
				return this._resolveAssetUrl(payload.ref);

			case 'session.get': {
				const session = this.chatToysApp.streamSession;
				const snap = session ? session.getSnapshot({ withPoints: this._perms.has('points:read') }) : null;
				if (!snap)
					return null;
				snap.chatters = snap.chatters.map((c) => ({
					...c,
					avatar: this._avatarUrl(c.avatar),
					avatarOriginal: c.avatar ?? null,
				}));
				return snap;
			}

			// per-chatter saved data, namespaced by this plugin's manifest id
			// (limits + batching live in main/system/pluginUserData.js)
			case 'userData.get':
				return this._userDataDB().get(this._dataId(), String(payload.user ?? ''));
			case 'userData.getMany':
				return this._userDataDB().getMany(this._dataId(), payload.users);
			case 'userData.set':
				return this._userDataDB().set(this._dataId(), String(payload.user ?? ''), payload.data);
			case 'userData.update':
				return this._userDataDB().update(this._dataId(), String(payload.user ?? ''), payload.patch);
			case 'userData.delete':
				return this._userDataDB().remove(this._dataId(), String(payload.user ?? ''));
			case 'userData.top':
				return this._userDataDB().top(this._dataId(), payload.field, { limit: payload.limit, order: payload.order });
			case 'userData.limits':
				return { ...this._userDataDB().limits };

			// trigger other toys' commands (API level 4)
			case 'toyCommands.list':
				return this._listToyCommands();

			case 'toyCommands.run':
				return this._runToyCommand(payload);

			case 'obs.isLive':
				// OBSConnectionManager exposes a reactive live flag; fall back false.
				return !!(this.chatToysApp.obsConnMgr && this.chatToysApp.obsConnMgr.isLive
					? this.chatToysApp.obsConnMgr.isLive.value
					: false);

			default:
				throw new Error(`Unhandled request "${type}"`);
		}
	}


	// =====================================================================
	// Omni widget turns
	// =====================================================================
	//
	// An Omni group shows one alert at a time. Built-in alert toys hold their
	// StateTickerQueue while another toy in the group is on screen; a plugin's
	// show/wait logic lives in its sandbox, so it asks for a turn instead:
	//
	//   const t = await CT.omni.turn();   // waits for the slot (instant if not in an Omni)
	//   ...show the alert...
	//   CT.omni.done();                   // hand the slot back
	//
	// While a turn is held, isShowing() is true, so the other toys in the
	// group wait. A turn is released automatically after maxMs (default 60s)
	// so a plugin can never jam the slot. Call it from the plugin's headless
	// script: its widget may be open in several places at once.

	/**
	 * Is this plugin on screen right now (holding an Omni turn)? Read by the
	 * Omni toy to gate the other toys in its group.
	 *
	 * @returns {boolean}
	 */
	isShowing() {
		return !!this._omniHolder;
	}


	/**
	 * Queue a turn request; resolves when it's granted.
	 *
	 * @param {Object} payload - { maxMs? } how long the turn may be held (1-120s, default 60s)
	 * @returns {Promise<{id: number, inOmni: boolean}>}
	 */
	_omniTurn(payload = {}) {
		if (this._omniQueue.length >= OMNI_MAX_WAITING)
			return Promise.reject(new Error(`omni.turn: ${OMNI_MAX_WAITING} turns are already waiting`));
		const maxMs = Math.max(1000, Math.min(OMNI_MAX_HOLD_MS, Number(payload.maxMs) || OMNI_DEFAULT_HOLD_MS));
		return new Promise((resolve, reject) => {
			this._omniQueue.push({ id: ++this._omniSeq, maxMs, resolve, reject });
			this._omniPump();
		});
	}


	/**
	 * Release a turn (the current one if no id is given, or if the id matches).
	 *
	 * @param {Object} payload - { id? }
	 * @returns {boolean} true if a turn was released
	 */
	_omniDone(payload = {}) {
		const h = this._omniHolder;
		if (!h) return false;
		if (payload.id != null && payload.id !== h.id) return false;
		this._omniRelease();
		return true;
	}


	_omniRelease() {
		const h = this._omniHolder;
		if (!h) return;
		(window.clearElectronTimeout || clearTimeout)(h.timer);
		this._omniHolder = null;
		this._omniPump();
	}


	/**
	 * Grant the next waiting turn if the slot is free. While another toy in
	 * our Omni group is showing, re-check every OMNI_POLL_MS (built-in toys
	 * re-check once a second on their tick).
	 */
	_omniPump() {
		if (this._omniHolder || this._omniQueue.length === 0 || this._ended)
			return;

		const registry = this.chatToysApp.omniRegistry;
		if (registry && registry.isBlocking(this.slug)) {
			if (!this._omniPoll) {
				const setT = window.setElectronTimeout || setTimeout;
				this._omniPoll = setT(() => { this._omniPoll = null; this._omniPump(); }, OMNI_POLL_MS);
			}
			return;
		}

		const next = this._omniQueue.shift();
		const setT = window.setElectronTimeout || setTimeout;
		this._omniHolder = {
			id: next.id,
			timer: setT(() => {
				if (this._omniHolder && this._omniHolder.id === next.id) {
					console.warn(`[PluginToy] "${this.slug}" held its Omni turn for ${next.maxMs}ms without calling done(); releasing`);
					this._omniRelease();
				}
			}, next.maxMs),
		};
		next.resolve({ id: next.id, inOmni: !!(registry && registry.getOmniFor(this.slug)) });
	}


	// =====================================================================
	// Helpers
	// =====================================================================

	/**
	 * The key this plugin's saved per-chatter data lives under: its permanent
	 * manifest id (so a reinstall or slug change keeps the data).
	 *
	 * @returns {string}
	 */
	_dataId() {
		return String(this.manifest.id || this.manifest.slug);
	}


	/**
	 * @returns {Object} window.pluginDataDB (throws if unavailable)
	 */
	_userDataDB() {
		const db = window.pluginDataDB;
		if (!db)
			throw new Error('Per-viewer plugin data is not available in this window');
		return db;
	}

	/**
	 * Resolve an asset ref to a fetchable URL. A ref containing a slash is
	 * treated as a plugin-relative path under this plugin's served folder;
	 * otherwise it's treated as an asset id and routed through Toy.getAssetPath.
	 *
	 * @param {string} ref
	 * @returns {string}
	 */
	_resolveAssetUrl(ref) {
		if (typeof ref !== 'string' || ref === '')
			return '';
		if (ref.includes('/')) {
			const port = this.chatToysApp.serverPort.value;
			return `http://localhost:${port}/plugins/${this.manifest.slug}/${ref.replace(/^\/+/, '')}`;
		}
		return this.getAssetPath(ref);
	}


	/**
	 * Turn a chatter avatar URL into one that works inside a plugin iframe.
	 *
	 * Plugin widgets are sandboxed pages on localhost. A plain <img> of a
	 * YouTube/Twitch avatar from there sends the localhost page as Referer
	 * (YouTube's avatar CDN can reject that - the Horse Racing bug), and a
	 * canvas/WebGL plugin can't use it at all without CORS. So remote avatars
	 * go through the widget server's /avatar-proxy: fetched server-side with
	 * no Referer, cached, and served with CORS. Hosts the proxy doesn't cover
	 * are redirected to the original URL, so this is never worse than raw.
	 * Relative app paths (e.g. the Chat Toys system avatar) are made absolute.
	 *
	 * @param {?string} url
	 * @returns {?string}
	 */
	_avatarUrl(url) {
		if (typeof url !== 'string' || url === '')
			return null;
		const port = this.chatToysApp.serverPort.value;
		if (/^https?:\/\//i.test(url))
			return `http://localhost:${port}/avatar-proxy?url=${encodeURIComponent(url)}`;
		if (url.startsWith('/builtin/'))
			return `http://localhost:${port}/live${url}`;
		if (url.startsWith('/'))
			return `http://localhost:${port}${url}`;
		return url;
	}


	/**
	 * Reduce a DB user row to a safe subset for the sandbox.
	 *
	 * @param {?Object} user
	 * @returns {?Object}
	 */
	_sanitizeUser(user) {
		if (!user) return null;
		return {
			id: user.youtube_id ?? user.id ?? null,
			displayName: user.display_name ?? user.displayName ?? null,
			points: user.points ?? 0,
		};
	}


	/**
	 * Reduce a chat message to a safe subset for the sandbox.
	 *
	 * @param {Object} c
	 * @returns {Object}
	 */
	_sanitizeChat(c) {
		return {
			id: c.id ?? null,
			user: c.author ?? null,
			userId: c.authorUniqueID ?? null,
			avatar: this._avatarUrl(c.authorPFPUrl),
			avatarOriginal: c.authorPFPUrl ?? null,
			isMember: !!c.isMember,
			text: c.messageText ?? '',
			emojis: c.emojis ?? [],
			platform: c.source ?? null,
		};
	}


	// =====================================================================
	// Triggering other toys' commands (commands:run, API level 4)
	// =====================================================================

	/**
	 * The commands of every running toy except this plugin, for
	 * CT.toyCommands.list().
	 *
	 * @returns {Array<Object>} [{ slug, toy, command, enabled, active,
	 *   description, params, cost, costEnabled, coolDown, groupCoolDown,
	 *   memberOnly, superOnly }]
	 */
	_listToyCommands() {

		const cp = this.chatToysApp.commandProcessor;
		const all = cp.commandsRef.value || {};
		const bySlug = cp.lookup.value.bySlug || {};
		const out = [];

		for (const [slug, standing] of Object.entries(bySlug)) {

			const cmd = all[slug];
			const toy = slug.split(/__/, 2)[0];
			if (!cmd || toy === this.manifest.slug)
				continue;

			out.push({
				slug,
				toy,
				command: cmd.command,
				enabled: !!cmd.enabled,
				active: !!standing.active,
				description: cmd.description || '',
				params: (cmd.params || []).map((p) => ({ name: p.name, type: p.type, optional: !!p.optional })),
				cost: Number(cmd.cost) || 0,
				costEnabled: !!cmd.costEnabled,
				coolDown: Number(cmd.coolDown) || 0,
				groupCoolDown: Number(cmd.groupCoolDown) || 0,
				memberOnly: !!cmd.memberOnly,
				superOnly: !!cmd.superOnly,
			});
		}

		return out;
	}


	/**
	 * Find a running toy's command by its full slug ('headPat__headpat') or by
	 * the word chat types ('headpat' or '!headpat'). Never returns one of this
	 * plugin's own commands (a plugin running itself could loop).
	 *
	 * @param {*} ref - slug or command word
	 * @returns {?Object} the command's settings record, or null
	 */
	_resolveToyCommand(ref) {

		const cp = this.chatToysApp.commandProcessor;
		const all = cp.commandsRef.value || {};
		const bySlug = cp.lookup.value.bySlug || {};
		const key = String(ref ?? '').trim().replace(/^!/, '');
		if (!key)
			return null;

		let cmd = bySlug[key] ? all[key] : null;
		if (!cmd && cp.commandMap)
			cmd = cp.commandMap[key] || cp.commandMap[key.toLowerCase()] || null;

		if (!cmd || !cmd.slug || cmd.slug.split(/__/, 2)[0] === this.manifest.slug)
			return null;

		return cmd;
	}


	/**
	 * Run another toy's command, as if it had been typed in chat, for
	 * CT.toyCommands.run(). Follows the Twitch redeem pattern: a chat-shaped
	 * message with source:'plugin' and _commandSlug goes straight into
	 * CommandProcessor.handleChats, so it never shows in on-screen chat.
	 *
	 * Plugin runs are free (no points needed or taken, no viewer record
	 * written). The command's own cooldowns apply, keyed to payload.user.id,
	 * unless skipCooldown is set, which needs commands:skip-cooldown.
	 *
	 * Resolves (never rejects) with the outcome once the toy accepts or
	 * rejects; rejects only on misuse (missing permission, rate cap).
	 *
	 * @param {Object} payload
	 * @param {string} payload.command - command slug or word
	 * @param {string|Array<string>} [payload.params] - parameters
	 * @param {{id?: string, name?: string}} [payload.user] - who it's for
	 * @param {boolean} [payload.skipCooldown] - ignore the command's cooldowns
	 * @returns {Promise<{ok: boolean, reason?: string, command?: string}>}
	 */
	_runToyCommand(payload = {}) {

		const skipCooldown = payload.skipCooldown === true;
		if (skipCooldown && !this._perms.has('commands:skip-cooldown'))
			throw new Error('Permission denied: skipCooldown requires commands:skip-cooldown');

		// rate cap per plugin
		const now = Date.now();
		this._runTimes = (this._runTimes || []).filter((t) => now - t < RUN_RATE_WINDOW_MS);
		if (this._runTimes.length >= RUN_RATE_MAX)
			throw new Error(`Too many commands: at most ${RUN_RATE_MAX} per ${RUN_RATE_WINDOW_MS / 1000}s`);
		this._runTimes.push(now);

		const cmd = this._resolveToyCommand(payload.command);
		if (!cmd)
			return Promise.resolve({ ok: false, reason: 'No running toy has that command' });

		// params: one line, trimmed, capped
		const rawParams = Array.isArray(payload.params) ? payload.params.join(' ') : String(payload.params ?? '');
		const params = rawParams.replace(/[\r\n\t]+/g, ' ').trim().slice(0, RUN_PARAMS_MAX_LEN);

		// who it's for: a plugin-scoped id so it can't pose as a real viewer
		const u = payload.user || {};
		const userId = String(u.id ?? 'anon').slice(0, 64);
		const userName = String(u.name ?? this.manifest.name ?? 'Plugin').slice(0, 40);

		const msg = {
			id: `plugin:${this.manifest.slug}:${uuidv4()}`,
			authorUniqueID: `plugin:${this.manifest.slug}:${userId}`,
			author: userName,
			authorPFPUrl: undefined,
			messageText: params ? `!${cmd.command} ${params}` : `!${cmd.command}`,
			emojis: [],
			time: now,
			isMember: false,
			streamID: 'plugin',
			isSuper: false,
			bits: 0,

			// CommandProcessor: free, no viewer record, drops reported back
			source: 'plugin',
			// dispatch to exactly this command even if another toy shares the word
			_commandSlug: cmd.slug,
			// CommandProcessor.validateCommand: skip cooldowns (perm-checked above)
			_skipCooldown: skipCooldown,
			// which plugin asked
			_plugin: this.manifest.slug,
		};

		const cp = this.chatToysApp.commandProcessor;
		if (!this._pendingRuns)
			this._pendingRuns = new Set();

		return new Promise((resolve) => {

			let timer = null;

			/**
			 * Settle once and unhook.
			 *
			 * @param {{ok: boolean, reason?: string}} result
			 */
			const finish = (result) => {
				if (!this._pendingRuns.has(finish))
					return;
				this._pendingRuns.delete(finish);
				clearTimeout(timer);
				cp.offCommandRun(onRun);
				cp.offCommandReject(onReject);
				resolve({ ...result, command: cmd.command });
			};

			/** @param {string} word @param {Object} m - the message that ran */
			const onRun = (word, m) => {
				if (m && m.id === msg.id) finish({ ok: true });
			};

			/** @param {string} slug @param {Object} m @param {string} reason */
			const onReject = (slug, m, reason) => {
				if (m && m.id === msg.id) finish({ ok: false, reason: String(reason || 'Rejected') });
			};

			this._pendingRuns.add(finish);
			cp.onCommandRun(onRun);
			cp.onCommandReject(onReject);
			timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), RUN_ANSWER_TIMEOUT_MS);

			try {
				cp.handleChats([msg]);
			} catch (e) {
				console.error(`[PluginToy:${this.manifest.slug}] toyCommands.run threw`, e);
				finish({ ok: false, reason: 'Command failed' });
			}
		});
	}


	/**
	 * Tear down chat hook, pending handshakes, and timers.
	 */
	end() {

		super.end();

		// settle any CT.toyCommands.run still waiting on a toy
		if (this._pendingRuns) {
			for (const finish of [...this._pendingRuns])
				finish({ ok: false, reason: 'Plugin stopped' });
		}

		if (this._onChat) {
			this.chatToysApp.chatProcessor.removeNewChatsListener(this._onChat);
			this._onChat = null;
		}

		if (this._offSession) {
			this._offSession();
			this._offSession = null;
		}
		clearTimeout(this._sessionTimer);
		this._sessionTimer = null;

		for (const timer of this._handshakeTimers.values())
			window.clearElectronTimeout(timer);
		this._handshakeTimers.clear();

		for (const hs of this._pendingHandshakes.values()) {
			try { hs.reject('Plugin disabled'); } catch (e) { /* noop */ }
		}
		this._pendingHandshakes.clear();

		// Omni: drop waiting turns and free the slot for the rest of the group
		this._ended = true;
		for (const w of this._omniQueue) {
			try { w.reject(new Error('Plugin disabled')); } catch (e) { /* noop */ }
		}
		this._omniQueue = [];
		if (this._omniPoll) {
			(window.clearElectronTimeout || clearTimeout)(this._omniPoll);
			this._omniPoll = null;
		}
		if (this._omniHolder) {
			(window.clearElectronTimeout || clearTimeout)(this._omniHolder.timer);
			this._omniHolder = null;
		}
		this._brokerListeners.clear();
	}

}


/**
 * Mint a per-plugin Toy subclass with statics filled from a manifest. The
 * returned class plugs into ToyManager / ToysData / LiveLayout exactly like a
 * built-in toy constructor.
 *
 * @param {Object} manifest - the plugin manifest (already validated)
 * @param {Object} [options]
 * @param {import('vue').Component} [options.optionsPageComponent] - generic
 *   PluginSettingsPage (passed in to avoid a hard import cycle during drafting)
 * @returns {typeof PluginToy} a ready-to-instantiate subclass
 */
export function makePluginToyClass(manifest, options = {}) {

	const widgetComponents = (manifest.widgets || []).map(w => ({
		component: PluginWidgetHost,
		key: w.key,
		slug: w.slug,
		description: w.description || w.name || '',
		allowResize: w.allowResize !== false,
		lockAspectRatio: !!w.lockAspectRatio,

		// plugin-specific extras PluginWidgetHost reads off `widgetInfo`.
		// `widgetSlug` is a stable copy of the widget slug because LiveLayout
		// overwrites `slug` with the TOY slug when it builds its widget list.
		pluginSlug: manifest.slug,
		widgetSlug: w.slug,
		entry: w.entry,
		permissions: manifest.permissions || [],
		defaultBox: w.defaultBox || null,
	}));

	class MintedPluginToy extends PluginToy {}

	// Omni: one widget may be marked "omni": true. That makes the plugin an
	// alert toy the Omni widget can include (its turns come from CT.omni).
	const omniWidget = (manifest.widgets || []).find((w) => w && w.omni === true);
	if (omniWidget) {
		MintedPluginToy.isAlertToy = true;
		MintedPluginToy.alertWidgetSlug = omniWidget.slug;
	}

	// identity + presentation
	MintedPluginToy.manifest = manifest;
	MintedPluginToy.slug = manifest.slug;
	// NOTE: a function's `.name` is non-writable, so a plain assignment throws
	// a TypeError in strict mode (ES modules). Built-in toys get away with
	// `static name = '...'` (define-property semantics); we must do the same
	// explicitly or registration blows up and the plugin silently never loads.
	Object.defineProperty(MintedPluginToy, 'name', { value: manifest.name, configurable: true });
	MintedPluginToy.desc = manifest.description || '';
	MintedPluginToy.themeColor = manifest.themeColor || '#888888';

	// classification → which tab (toy/game/tool). `isTool` is derived from this
	// by the base Toy getter, so we must NOT assign it here (it's read-only).
	MintedPluginToy.toyClass = manifest.class || 'toy';

	// Served icon URL (if the manifest declares one). Built-in toys resolve
	// their icon from assets/icons/<slug>.png; plugins have no such bundled
	// asset, so we point at the plugin's own served icon. Icon render sites
	// (the add modal, the vertical strip) fall back to `iconURL` when present.
	const iconPort = (typeof window !== 'undefined' && window.initPort) || 3001;
	MintedPluginToy.iconURL = manifest.icon
		? `http://localhost:${iconPort}/plugins/${manifest.slug}/${String(manifest.icon).replace(/^\/+/, '')}`
		: null;

	// surfaces consumed by Toy machinery / live page
	MintedPluginToy.widgetComponents = widgetComponents;
	MintedPluginToy.optionsPageComponent = options.optionsPageComponent || null;

	return MintedPluginToy;
}
