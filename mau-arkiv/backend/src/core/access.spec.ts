import assert from 'node:assert/strict';
import test from 'node:test';
import { NavigationItem } from '@mau-arkiv/shared';
import { canAccessNavigationBranch, canAccessNavigationItem, hasPrivilege } from './access';

const parent: NavigationItem = {
    uid: 'restricted',
    title: 'Restricted',
    description: '',
    rootUri: '/archive/restricted',
    privilegeGroups: ['archive-readers'],
    type: 'parent',
    form: null
};

const form: NavigationItem = {
    uid: 'search-form',
    parentUid: parent.uid,
    title: 'Search',
    description: '',
    rootUri: '',
    privilegeGroups: [],
    type: 'form',
    form: { database: { statement: 'SELECT 1' } }
};

test('denies access when no privilege groups are configured', () => {
    assert.equal(hasPrivilege(['archive-readers'], []), false);
    assert.equal(canAccessNavigationItem(['archive-readers'], { ...parent, privilegeGroups: [] }), false);
});

test('uses the parent node privilege groups for forms', () => {
    assert.equal(canAccessNavigationItem(['archive-readers'], form, [parent, form]), true);
    assert.equal(canAccessNavigationItem(['other-group'], form, [parent, form]), false);
    assert.equal(canAccessNavigationItem(['archive-readers'], { ...form, parentUid: undefined }, [form]), false);
});

test('hides descendants of inaccessible navigation nodes', () => {
    const child = { ...form, parentUid: parent.uid };
    assert.equal(canAccessNavigationBranch(['other-group'], child, [parent, child]), false);
    assert.equal(canAccessNavigationBranch(['archive-readers'], child, [parent, child]), true);
    assert.equal(canAccessNavigationBranch(['archive-readers'], child, [child]), false);
});
