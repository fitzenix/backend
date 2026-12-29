import { Gym } from '../gyms/gym.model';
import { User } from '../users/user.model';
import { associate, Organization, rootId } from './scope';

export async function migrateBranches(apply = false) {
  let scanned = 0,
    changed = 0,
    invalid = 0;
  for await (const gym of Gym.find({ deletedAt: null }).cursor()) {
    scanned++;
    try {
      const root = rootId(gym);
      if (!(await User.exists({ _id: gym.owner, gym: root, role: 'gym_owner', deletedAt: null })))
        throw Error('Owner mismatch');
      const org = await Organization.findById(root);
      if (org && (!org.owner.equals(gym.owner) || !org.primaryBranch.equals(root)))
        throw Error('Organization mismatch');
      if (!root.equals(gym._id)) {
        if (
          !org ||
          !gym.branchCode ||
          !gym.branchSlot ||
          !(await Gym.exists({ _id: root, owner: gym.owner, deletedAt: null }))
        )
          throw Error('Orphan branch');
        continue;
      }
      if (org && gym.organizationId && gym.branchCode && gym.branchSlot === 1) continue;
      if (apply) await associate(gym);
      changed++;
      console.log(apply ? 'associated' : 'would associate', String(gym._id));
    } catch (e) {
      invalid++;
      console.error(String(gym._id), e instanceof Error ? e.message : 'validation failed');
    }
  }
  return { apply, scanned, changed, invalid };
}
