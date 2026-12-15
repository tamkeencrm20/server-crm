import User from '../models/User.js';
import { ROLES } from '../config/constants.js';

/**
 * Who hears about what.
 *
 * Every event used to work out its own recipients inline, which is how a
 * system ends up notifying leaders about enrolments and nobody about the
 * lead that arrived an hour ago and was never touched. The rules live here
 * instead, in one readable place, so "who gets told when a lead arrives" has
 * a single answer that can be changed once.
 *
 * Scope follows the same rule as everywhere else in the CRM: an admin sees
 * every branch, everyone else sees their own. A Dubai team leader is not
 * told about an Ajman lead.
 */

/** Ids only — these feed straight into notifyMany and the push sender. */
async function idsOf(filter) {
  const users = await User.find({ ...filter, isActive: true }).select('_id').lean();
  return users.map((u) => u._id);
}

/**
 * The people who should know a lead arrived, besides the agent it went to.
 *
 * Managers and media buyers both asked for this, for different reasons: a
 * manager watches that the branch is keeping up, and a media buyer watches
 * whether the money spent this morning is producing anything. Neither of
 * them is going to call the customer, so the agent stays the primary and
 * these are copied in.
 *
 * @param {object} lead
 * @param {string} [excludeId] the agent already notified directly
 */
export async function leadWatchers(lead, excludeId) {
  const branch = lead.branch?._id ?? lead.branch;

  const ids = await idsOf({
    $or: [
      // Admins see every branch, so they are not filtered by one.
      { role: ROLES.ADMIN },
      { role: ROLES.MEDIA_BUYER, branch },
    ],
  });

  return excludeId ? ids.filter((id) => String(id) !== String(excludeId)) : ids;
}

/**
 * Who hears that a lead's status moved.
 *
 * Narrower than arrival on purpose. A branch can move a hundred leads
 * through "contacted" in a morning, and notifying the manager on each one
 * trains them to ignore the badge entirely — at which point the alerts that
 * matter are lost with the rest. Only the owning agent is told, and only
 * about a change somebody else made.
 *
 * This was the owning agent and their team leader. With that rank gone the
 * leader's copy goes with it, rather than being handed to the administration
 * — a hundred "contacted" a morning is exactly the flood the rule above
 * exists to prevent, and it would be worse aimed at every branch at once.
 *
 * @param {object} lead
 * @param {string} actorId whoever made the change
 */
export async function statusWatchers(lead, actorId) {
  const owner = lead.assignedTo?._id ?? lead.assignedTo;

  // The owner hears about a change they did not make themselves — a manager
  // correcting a status, or a reassignment, behind their back.
  const recipients = owner ? [owner] : [];

  return recipients.filter((id) => String(id) !== String(actorId));
}

/**
 * Who hears that a lead actually enrolled.
 *
 * The media buyer belongs here and was missing. They are told when a lead
 * arrives and then never told whether it came to anything, which is the
 * half of the loop that decides where the next budget goes — the person
 * who paid for the ad could not find out that it worked without going and
 * reading the pipeline themselves.
 *
 * Built here rather than inline at the call site, which is how the media
 * buyer came to be left out of it in the first place.
 *
 * @param {object} lead
 * @param {string} [actorId] whoever recorded the enrolment; they know
 */
export async function enrolmentWatchers(lead, actorId) {
  const branch = lead.branch?._id ?? lead.branch;

  const ids = await idsOf({
    $or: [
      { role: ROLES.ADMIN },
      { role: ROLES.MEDIA_BUYER, branch },
    ],
  });

  return actorId ? ids.filter((id) => String(id) !== String(actorId)) : ids;
}

/**
 * Admins: the escalation audience.
 *
 * It was admins and the branch's team leaders. An escalation is the one
 * place where losing that rank costs something real — somebody inside the
 * branch used to catch it first — so these keep going all the way up rather
 * than quietly going nowhere.
 */
export async function escalationWatchers() {
  return idsOf({ role: ROLES.ADMIN });
}
