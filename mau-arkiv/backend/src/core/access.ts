import navigationManager from '../models/navigation/navigation-manager';
import { NavigationItem } from '@mau-arkiv/shared';

const CONTENT_PREFIX = '/content/';

export function hasPrivilege(roles: readonly string[], privilegeGroups: readonly string[] | undefined): boolean {
    return !!privilegeGroups?.length && privilegeGroups.some(group => roles.includes(group));
}

export function canAccessNavigationItem(
    roles: readonly string[],
    item: NavigationItem | undefined,
    items: readonly NavigationItem[] = navigationManager.getValue()
): boolean {
    if (!item) return false;

    if (item.form && !item.parentUid) return false;
    const owner = item.form
        ? items.find(candidate => candidate.uid === item.parentUid)
        : item;

    return hasPrivilege(roles, owner?.privilegeGroups);
}

export function canAccessNavigationBranch(
    roles: readonly string[],
    item: NavigationItem | undefined,
    items: readonly NavigationItem[] = navigationManager.getValue()
): boolean {
    const visited = new Set<string>();
    let current = item;

    while (current) {
        const parentUid = current.parentUid;
        if (visited.has(current.uid) || !canAccessNavigationItem(roles, current, items)) {
            return false;
        }
        visited.add(current.uid);
        const parent = parentUid
            ? items.find(candidate => candidate.uid === parentUid)
            : undefined;
        if (parentUid && !parent) return false;
        current = parent;
    }

    return !!item;
}

export function canAccess(roles: string[], uri: string): boolean {
    let path: string;
    try {
        path = decodeURIComponent(uri.split('?')[0]);
    } catch {
        return false;
    }
    if (path.includes('..') || path.includes('\\') || !path.startsWith(CONTENT_PREFIX)) {
        return false;
    }

    const uid = path.slice(CONTENT_PREFIX.length).split('/')[0];
    if (!uid) return false;

    const items = navigationManager.getValue();
    return items.some(item => String(item.uid) === uid && canAccessNavigationItem(roles, item, items));
}
