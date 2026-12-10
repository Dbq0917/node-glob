// a `!` ignore pattern re-includes what an earlier pattern ignored,
// and keeps the children of a directory from being ignored when a
// negation can match below it

import { PathScurryPosix } from 'path-scurry'
import { assert, test } from 'ubqtest'
import { Ignore } from '../dist/esm/index.js'

test('the last matching pattern decides', () => {
  const cwd = new PathScurryPosix('/a').cwd
  const ign = new Ignore(
    ['flat/**', '!flat/f1999.js'],
    { platform: 'linux' },
    cwd,
  )
  const ignored = (p: string) => ign.ignored(cwd.resolve(p))
  assert.equal(ignored('/a/flat'), true)
  assert.equal(ignored('/a/flat/f0.js'), true)
  assert.equal(ignored('/a/flat/f1999.js'), false)
  assert.equal(ignored('/a/keep.js'), false)
  // a later pattern can ignore the path again
  const re = new Ignore(
    ['flat/**', '!flat/f1999.js', 'flat/f1999.js'],
    { platform: 'linux' },
    cwd,
  )
  assert.equal(re.ignored(cwd.resolve('/a/flat/f1999.js')), true)
})

test('negation keeps ignored children reachable', () => {
  const cwd = new PathScurryPosix('/a').cwd
  const ign = new Ignore(
    ['flat/**', '!flat/f1999.js'],
    { platform: 'linux' },
    cwd,
  )
  const childrenIgnored = (p: string) =>
    ign.childrenIgnored(cwd.resolve(p))
  // the negation can match below flat, so it must be walked
  assert.equal(childrenIgnored('/a/flat'), false)
  // but no negation can match below other ignored directories
  const deep = new Ignore(
    ['flat/**', 'deep/**', '!flat/f1999.js'],
    { platform: 'linux' },
    cwd,
  )
  assert.equal(deep.childrenIgnored(cwd.resolve('/a/deep')), true)
  // or below the cwd itself, when everything is ignored
  const all = new Ignore(
    ['**', '!flat/f1999.js'],
    { platform: 'linux' },
    cwd,
  )
  assert.equal(all.childrenIgnored(cwd), false)
})

test('absolute negation patterns', () => {
  const cwd = new PathScurryPosix('/a').cwd
  const ign = new Ignore(
    ['flat/**', '!/a/flat/f1999.js'],
    { platform: 'linux' },
    cwd,
  )
  assert.equal(ign.ignored(cwd.resolve('/a/flat/f0.js')), true)
  assert.equal(ign.ignored(cwd.resolve('/a/flat/f1999.js')), false)
  assert.equal(ign.childrenIgnored(cwd.resolve('/a/flat')), false)
  // the walk gives the cwd itself, which has no relative path
  const all = new Ignore(
    ['/a/**', '!/a/deep/x'],
    { platform: 'linux' },
    cwd,
  )
  assert.equal(all.childrenIgnored(cwd), false)
})
