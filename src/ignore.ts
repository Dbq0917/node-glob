// give it a pattern, and it'll be able to tell you if
// a given path should be ignored.
// Ignoring a path ignores its children if the pattern ends in /**
// Patterns are evaluated in the order they are written, and the last
// matching pattern decides. A leading ! re-includes a path.
// Ignores are always parsed in dot:true mode

import type { MinimatchOptions } from 'minimatch'
import { escape, Minimatch } from 'minimatch'
import type { Path } from 'path-scurry'
import { Pattern } from './pattern.js'
import type { GlobWalkerOpts } from './walker.js'

export interface IgnoreLike {
  ignored?: (p: Path) => boolean
  childrenIgnored?: (p: Path) => boolean
  add?: (ignore: string) => void
}

/**
 * A single ignore pattern, in the order it was written.
 */
interface IgnoreRule {
  matcher: Minimatch
  negated: boolean
  children: boolean
  absolute: boolean
}

const defaultPlatform: NodeJS.Platform =
  (
    typeof process === 'object' &&
    process &&
    typeof process.platform === 'string'
  ) ?
    process.platform
  : 'linux'

/**
 * Class used to process ignored patterns
 */
export class Ignore implements IgnoreLike {
  /**
   * The patterns in the order they were written. A later match
   * replaces an earlier one, so a negated pattern can re-include a
   * path that an earlier pattern ignored.
   */
  rules: IgnoreRule[]
  relative: Minimatch[]
  relativeChildren: Minimatch[]
  absolute: Minimatch[]
  absoluteChildren: Minimatch[]
  platform: NodeJS.Platform
  mmopts: MinimatchOptions
  /**
   * The escaped glob for the directory that a pattern starting with
   * `/` is rooted at, with no trailing `/`.
   */
  slashRoot: string

  /**
   * Patterns that start with `/` (but not drive letters or UNC paths
   * on Windows) start at the `root` option if it is set, or else at
   * the root of `cwd`, the same as non-ignored patterns. If `cwd` is
   * not provided, they start at `/`.
   */
  constructor(
    ignored: string[],
    {
      nobrace,
      nocase,
      noext,
      noglobstar,
      normalize,
      platform = defaultPlatform,
      root,
      windowsPathsNoEscape,
      allowWindowsEscape,
      braceExpandMax = 10_000,
    }: GlobWalkerOpts,
    cwd?: Path,
  ) {
    this.rules = []
    this.relative = []
    this.absolute = []
    this.relativeChildren = []
    this.absoluteChildren = []
    this.platform = platform
    windowsPathsNoEscape =
      !!windowsPathsNoEscape || allowWindowsEscape === false
    this.mmopts = {
      braceExpandMax,
      dot: true,
      nobrace,
      nocase,
      noext,
      noglobstar,
      normalize,
      optimizationLevel: 2,
      platform,
      nocomment: true,
      nonegate: true,
      windowsPathsNoEscape,
    }
    const slashRoot = cwd?.resolve(root ?? '/').fullpath() ?? '/'
    this.slashRoot = escape(
      slashRoot.replace(/\\/g, '/').replace(/\/$/, ''),
      { magicalBraces: true, windowsPathsNoEscape },
    )
    for (const ign of ignored) this.add(ign)
  }

  add(ign: string) {
    // this is a little weird, but it gives us a clean set of optimized
    // minimatch matchers, without getting tripped up if one of them
    // ends in /** inside a brace section, and it's only inefficient at
    // the start of the walk, not along it.
    // It'd be nice if the Pattern class just had a .test() method, but
    // handling globstars is a bit of a pita, and that code already lives
    // in minimatch anyway.
    // Another way would be if maybe Minimatch could take its set/globParts
    // as an option, and then we could at least just use Pattern to test
    // for absolute-ness.
    // Yet another way, Minimatch could take an array of glob strings, and
    // a cwd option, and do the right thing.
    // A leading `!` negates the rule, so it re-includes a path that an
    // earlier rule excluded. Leave `!(...)` alone, so that it is still
    // parsed as a negative extglob rather than a negated rule.
    let negateOffset = 0
    while (
      ign.charAt(negateOffset) === '!' &&
      ign.charAt(negateOffset + 1) !== '('
    ) {
      negateOffset++
    }
    const negated = !!(negateOffset % 2)
    const mm = new Minimatch(
      negateOffset ? ign.slice(negateOffset) : ign,
      this.mmopts,
    )
    for (let i = 0; i < mm.set.length; i++) {
      const parsed = mm.set[i]
      const globParts = mm.globParts[i]
      // ubq: not measured: minimatch gives a globParts row for each set row
      if (!parsed || !globParts) {
        throw new Error('invalid pattern object')
      }
      // strip off leading ./ portions
      // https://github.com/isaacs/node-glob/issues/570
      // A pattern of only `.` or `./` is the cwd, so that one stays.
      while (
        parsed[0] === '.' &&
        globParts[0] === '.' &&
        parsed.length > 1 &&
        parsed[1] !== ''
      ) {
        parsed.shift()
        globParts.shift()
      }
      const p = new Pattern(parsed, globParts, 0, this.platform)
      const glob =
        p.root() === '/' ?
          `${this.slashRoot}/${p.rest()?.globString() ?? ''}`
        : p.globString()
      const m = new Minimatch(glob, this.mmopts)
      const children = globParts[globParts.length - 1] === '**'
      const absolute = p.isAbsolute()
      const rule: IgnoreRule = { matcher: m, negated, children, absolute }
      this.rules.push(rule)
      if (absolute) this.absolute.push(m)
      else this.relative.push(m)
      if (children) {
        if (absolute) this.absoluteChildren.push(m)
        else this.relativeChildren.push(m)
      }
    }
  }

  ignored(p: Path): boolean {
    return this.ignoredPath(
      this.relative.length ? p.relative() : '',
      this.absolute.length ? p.fullpath() : '',
    )
  }

  /**
   * The same as {@link Ignore.ignored}, for a path that has no Path
   * object.
   *
   * @param relative The string that `Path#relative()` gives for the
   * path. Only used if there are relative patterns.
   * @param fullpath The string that `Path#fullpath()` gives for the
   * path. Only used if there are absolute patterns.
   */
  ignoredPath(relative: string, fullpath: string): boolean {
    let ignored = false
    for (const rule of this.rules) {
      if (this.#matches(rule, relative, fullpath)) {
        ignored = !rule.negated
      }
    }
    return ignored
  }

  childrenIgnored(p: Path): boolean {
    const relative = p.relative()
    const fullpath = p.fullpath()
    // Work backwards, so a later negated pattern stops a read before
    // an earlier pattern that would have ignored the whole subtree.
    // A positive pattern can only prove that the whole subtree is
    // ignored if it ends in `**` and matches the directory. Otherwise,
    // keep looking at earlier patterns.
    for (let i = this.rules.length - 1; i >= 0; i--) {
      const rule = this.rules[i] as IgnoreRule
      if (rule.negated) {
        if (this.#mayMatchDescendant(rule, relative, fullpath))
          return false
      } else if (
        rule.children &&
        this.#matchesChildren(rule, relative, fullpath)
      ) {
        return true
      }
    }
    return false
  }

  #matches(rule: IgnoreRule, relative: string, fullpath: string): boolean {
    if (rule.absolute) {
      return (
        rule.matcher.match(fullpath) || rule.matcher.match(`${fullpath}/`)
      )
    }
    const rel = relative || '.'
    return rule.matcher.match(rel) || rule.matcher.match(`${rel}/`)
  }

  #matchesChildren(
    rule: IgnoreRule,
    relative: string,
    fullpath: string,
  ): boolean {
    return rule.absolute ?
        rule.matcher.match(`${fullpath}/`)
      : rule.matcher.match(`${relative || '.'}/`)
  }

  // True if a negated rule could match a path inside the directory, so
  // the walk can not skip the directory. A rule that only matches the
  // directory itself does not need a read of its children.
  #mayMatchDescendant(
    rule: IgnoreRule,
    relative: string,
    fullpath: string,
  ): boolean {
    if (rule.absolute) {
      return this.#mayMatchBelow(rule, fullpath)
    }
    // The cwd has no relative path portions, but every relative
    // pattern could match something below it.
    if (!relative) return true
    return this.#mayMatchBelow(rule, relative)
  }

  #mayMatchBelow(rule: IgnoreRule, path: string): boolean {
    const m = rule.matcher
    if (!rule.children) {
      // A partial match with no complete match means that the pattern
      // has portions left, so it can match a path below this one.
      return m.match(path, true) && !m.match(path) && !m.match(`${path}/`)
    }
    return m.match(path, true) || m.match(`${path}/`, true)
  }
}
