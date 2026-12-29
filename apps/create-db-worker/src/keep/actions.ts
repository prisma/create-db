import { hashProof } from '../keep-proof';
import { projectRecord, toDeletionDate } from '../project-expiry';
import { within } from '../time-limit';
import { MAX_TTL_MS } from '../ttl';
import { extendFreebuffClick, goesOn, reportClaimToFreebuff, scheduleDeletion, sendEvent, type KeepContext } from './background';
import {
	keepError,
	type CodeSent,
	type ErrorDetails,
	type KeepError,
	type KeepErrorCode,
	type KeepState,
	type KeepView,
	type Kept,
} from './contract';
import { isToken, parseCode, parseEmail } from './input';
import { agentSignup } from './offer';
import { confirmAccount, DATABASE_GONE, declineLink, NO_CLEAR_ANSWER, readLink, requestAccount, type Failure } from './platform';

/**
 * Keeping a database with an email address: the command asks for a code and
 * finishes with it, or the user presses the button in the email. Only the
 * platform sees the address, the code and the token of the link. They are never
 * stored, logged or put into an event here.
 */

/** Far more than a call to a project's record takes. */
const RECORD_CALL_MS = 5000;

/** The answer of a project's record, or undefined when it fails or takes too long. */
async function ask<T>(call: () => Promise<T>): Promise<T | undefined> {
	try {
		return await within(RECORD_CALL_MS, call());
	} catch {
		console.error('[keep] no answer from the record of a project');
		return undefined;
	}
}

/** Asks once more without an answer. Only for calls that change nothing the second time. */
async function askTwice<T>(call: () => Promise<T>): Promise<T | undefined> {
	const answer = await ask(call);
	return answer === undefined ? ask(call) : answer;
}

type Call = { projectId: string; proofs: string[]; telemetry: boolean };

async function checkProofs({ env }: KeepContext, { projectId, proofs }: Call) {
	const hashes = await Promise.all(proofs.map(hashProof));
	return ask(() => projectRecord(env.PROJECT_EXPIRY, projectId).checkProof(hashes));
}

/**
 * The error a call answers, with an event about it. Anyone can type a project
 * id, so the event names the project only after a right proof.
 */
function failing(context: KeepContext, step: 'request' | 'code', { projectId, telemetry }: Call) {
	const fail = (error: KeepErrorCode, details: ErrorDetails, properties: Record<string, unknown>) => {
		sendEvent(context, { projectId, telemetry }, 'keep_failed', { step, error, ...properties });
		return keepError(error, { ...details, projectId });
	};
	return {
		unproven: (error: KeepErrorCode) => fail(error, {}, {}),
		proven: (error: KeepErrorCode, details: ErrorDetails = {}) => fail(error, details, { 'project-id': projectId }),
	};
}

/** `link_not_valid` is about a link, and the command has none. */
const commandError = ({ error }: Failure): KeepErrorCode => (error === 'link_not_valid' ? 'service_unreachable' : error);

/** `create-db claim <projectId> --email`: keeps the database for now, and has the platform email a code and a button. */
export async function requestKeep(
	context: KeepContext,
	call: Call & { email: string; agent: string; caller: string },
): Promise<CodeSent | KeepError> {
	const { env } = context;
	const { projectId, agent, caller, telemetry } = call;
	const fail = failing(context, 'request', call);

	const email = parseEmail(call.email);
	if (!email) {
		return fail.unproven('invalid_email');
	}
	const proof = await checkProofs(context, call);
	if (!proof) {
		return fail.unproven('service_unreachable');
	}
	if (proof === 'failed') {
		return fail.unproven('proof_failed');
	}
	const record = projectRecord(env.PROJECT_EXPIRY, projectId);
	const kept = proof === 'ok' ? await ask(() => record.keep({ noEvents: !telemetry })) : null;
	if (!kept) {
		return fail.proven(kept === null ? 'database_gone' : 'service_unreachable');
	}

	const answer = await requestAccount(env, { projectId, email, agent, keepUntil: toDeletionDate(kept.deleteAt), caller });
	const settled = { answeredAt: Date.now(), refused: !answer.ok && answer.refused === true };
	const deleteAt = await askTwice(() => record.settleKeep(kept.requestId, settled));
	if (deleteAt && deleteAt < kept.deleteAt) {
		// The workflow that waited for this time may be over.
		scheduleDeletion(context, projectId, deleteAt);
	} else {
		if (kept.moved) {
			scheduleDeletion(context, projectId, kept.deleteAt);
		}
		// Each time, because an earlier try may have stopped right after it moved the deletion time.
		extendFreebuffClick(context, projectId, kept.deleteAt);
	}
	if (!answer.ok) {
		return fail.proven(commandError(answer), answer);
	}

	sendEvent(context, call, 'keep_requested', { 'project-id': projectId, agent, ...(!kept.moved && { repeat: true }) });
	return {
		success: true,
		state: 'code_sent',
		projectId,
		// An earlier one when the user has already pressed "This wasn't me".
		deletionDate: toDeletionDate(deleteAt ?? kept.deleteAt),
		...(kept.claimLinkEndsAt && { claimLinkEndsAt: toDeletionDate(kept.claimLinkEndsAt) }),
		codeExpiresAt: answer.codeExpiresAt,
	};
}

/** `create-db claim <projectId> --code`: moves the database to the user's account. */
export async function confirmWithCode(context: KeepContext, call: Call & { code: string }): Promise<Kept | KeepError> {
	const { projectId } = call;
	const fail = failing(context, 'code', call);

	const code = parseCode(call.code);
	if (!code) {
		return fail.unproven('invalid_code');
	}
	const proof = await checkProofs(context, call);
	if (!proof) {
		return fail.unproven('service_unreachable');
	}
	if (proof === 'failed') {
		return fail.unproven('proof_failed');
	}
	if (proof === 'gone') {
		return fail.proven('database_gone');
	}
	const answer = await confirm(context, call, { projectId, code });
	if (answer.ok) {
		return { success: true, state: 'kept', projectId, workspaceId: answer.workspaceId, databaseId: answer.databaseId };
	}
	// Claimed before: only a yes from the platform says that it was with this code.
	return proof === 'claimed' ? fail.proven('database_gone') : fail.proven(commandError(answer), answer);
}

/** From here on, the code and the button take the same way. */
async function confirm(
	context: KeepContext,
	{ projectId, telemetry }: { projectId: string; telemetry: boolean },
	secret: { projectId: string; code: string } | { token: string },
) {
	const record = projectRecord(context.env.PROJECT_EXPIRY, projectId);
	const started = await ask(() => record.startConfirm());
	if (!started) {
		return started === undefined ? NO_CLEAR_ANSWER : DATABASE_GONE;
	}
	const answer = await confirmAccount(context.env, secret);
	if (!answer.ok) {
		return answer;
	}

	// Stored before the answer, so that `create-db status` says `claimed` at once.
	// If only this fails, the database is still in the account.
	const isFirst = await ask(() => record.storeOutcome('claimed'));
	const workspaceId = answer.workspaceId.replace(/^wksp_/, '');
	reportClaimToFreebuff(context, projectId, workspaceId);
	if (isFirst) {
		sendEvent(context, { projectId, telemetry }, 'claim_successful', {
			'project-id': projectId,
			'claim-message-variant': 'final',
			'workspace-id': workspaceId,
			'database-id': answer.databaseId.replace(/^db_/, ''),
			'claim-method': answer.confirmedVia,
			'new-account': answer.createdUser,
		});
	}
	return answer;
}

/**
 * Puts a claim on record whose answer got lost: the platform has moved the
 * database, and here it still has a deletion time. The same call again gives
 * the same answer.
 */
async function recordLostClaim(context: KeepContext, projectId: string, token: string): Promise<void> {
	const record = projectRecord(context.env.PROJECT_EXPIRY, projectId);
	if (agentSignup(context.env) !== 'closed' && (await ask(() => record.read()))) {
		await confirm(context, { projectId, telemetry: true }, { token });
	}
}

/**
 * Finishes a "This wasn't me" that stopped half-way: the platform has stored it,
 * and the record here still has an open request. That one can also be a newer
 * one with another address. The platform knows, and then nothing changes.
 */
async function finishDecline(context: KeepContext, projectId: string, token: string): Promise<void> {
	const dates = await ask(() => projectRecord(context.env.PROJECT_EXPIRY, projectId).readDates());
	if (dates?.hasOpenRequest) {
		await declineKeepLink(context, token);
	}
}

/**
 * What the page behind the button shows. Decides nothing, because some mail
 * systems open every link. It only finishes what the user has decided before.
 */
export async function readKeepLink(context: KeepContext, token: string): Promise<KeepView> {
	const link = isToken(token) ? await readLink(context.env, token) : undefined;
	if (!link?.ok) {
		return { state: link ? link.state : 'link_not_valid' };
	}
	const { projectId } = link;
	sendEvent(context, { projectId, telemetry: true }, 'keep_page_viewed', { 'project-id': projectId });
	if (link.state === 'kept') {
		void goesOn(context, recordLostClaim(context, projectId, token));
	}
	if (link.state === 'declined') {
		void goesOn(context, finishDecline(context, projectId, token));
	}
	if (link.state !== 'open') {
		return { state: link.state };
	}

	const record = projectRecord(context.env.PROJECT_EXPIRY, projectId);
	const [outcome, dates] = await Promise.all([ask(() => record.readOutcome()), ask(() => record.readDates())]);
	if (outcome === 'deleted') {
		return { state: 'ended' };
	}
	const { agent, emailHint, databaseCreatedAt, keepUntil } = link;
	return { state: 'open', agent, emailHint, databaseCreatedAt, deletionDate: dates?.deleteAt ? toDeletionDate(dates.deleteAt) : keepUntil };
}

/** The button in the email: finishes like the code does. */
export async function confirmKeepLink(context: KeepContext, token: string): Promise<KeepState> {
	if (!isToken(token)) {
		return 'link_not_valid';
	}
	if (agentSignup(context.env) === 'closed') {
		return 'closed';
	}
	const link = await readLink(context.env, token);
	if (link.ok && link.state !== 'open') {
		return link.state;
	}
	const answer = link.ok ? await confirm(context, { projectId: link.projectId, telemetry: true }, { token }) : link;
	if (answer.ok) {
		return 'kept';
	}
	const projectId = link.ok ? link.projectId : undefined;
	sendEvent(context, { projectId, telemetry: true }, 'keep_failed', {
		step: 'button',
		error: answer.error,
		...(projectId && { 'project-id': projectId }),
	});
	return answer.state;
}

/**
 * "This wasn't me" in the email: this address gets no more of them, and the
 * database no more time than a new one. If somebody has asked with another
 * address since, that request goes on. Pressed again, it does the same again,
 * so nothing is missing when an answer got lost.
 */
export async function declineKeepLink(context: KeepContext, token: string): Promise<KeepState> {
	if (!isToken(token)) {
		return 'link_not_valid';
	}
	const pressedAt = Date.now();
	const answer = await declineLink(context.env, token);
	if (!answer.ok) {
		return answer.state;
	}

	const { projectId } = answer;
	sendEvent(context, { projectId, telemetry: true }, 'keep_declined', { 'project-id': projectId });
	if (!answer.requestEnded) {
		return 'declined';
	}
	const record = projectRecord(context.env.PROJECT_EXPIRY, projectId);
	const latest = Math.floor((Date.now() + MAX_TTL_MS) / 1000) * 1000;
	const deleteAt = await askTwice(() => record.decline({ pressedAt, latest }));
	if (deleteAt && deleteAt <= latest) {
		// Each time, because an earlier try may have stopped right after it moved the deletion time.
		scheduleDeletion(context, projectId, deleteAt);
	}
	return deleteAt === undefined ? 'try_again' : 'declined';
}
