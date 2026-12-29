> This repository is maintained by [Long Shot Labs](https://www.longshotlabs.co/). Please consider [financially supporting our mission](https://github.com/sponsors/longshotlabs) to provide useful and supported code packages to the world.

![NPM](https://img.shields.io/npm/l/mongo-object?style=for-the-badge)

[![npm](https://img.shields.io/npm/v/mongo-object?style=for-the-badge)](https://www.npmjs.com/package/mongo-object)

![node-current](https://img.shields.io/node/v/mongo-object?style=for-the-badge)

![npm bundle size](https://img.shields.io/bundlephobia/min/mongo-object?style=for-the-badge)

# NPM: mongo-object

An API for interacting with a MongoDB document or modifier.

Path mutation and expansion methods ignore paths containing `__proto__`,
`constructor`, or `prototype` as a path component. They traverse only own
properties, so inherited objects are never modified through a path. Existing
document fields with these names can still be indexed and flattened as data.

## Documents with keys that start with `$`

By default, a top-level key that starts with `$` is assumed to be a MongoDB
operator. If the object is a normal document, pass `isModifier: false` to treat
such keys as ordinary keys:

```js
const obj = new MongoObject({ $body: { a: 1 }, b: 2 }, [], { isModifier: false })

obj.getFlatObject() // { '$body.a': 1, b: 2 }
```

## Changelog

3.0.0 Includes TypeScript types and exports as an ECMAScript Module. Otherwise it should be identical to 2.0.0.
