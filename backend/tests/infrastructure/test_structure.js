// Static dependency checks never import the database or start workers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '../..');
const skip = new Set(['node_modules', 'uploads', 'logs', '.vscode']);
function walk(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        if (skip.has(entry.name)) return [];
        const file = path.join(directory, entry.name);
        return entry.isDirectory() ? walk(file) : [file];
    });
}
const sources = walk(root).filter(file => file.endsWith('.js'));
for (const file of sources) {
    const source = fs.readFileSync(file, 'utf8');
    for (const [, request] of source.matchAll(/require(?:\.resolve)?\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
        assert.doesNotThrow(() => createRequire(file).resolve(request), `${path.relative(root, file)} -> ${request}`);
    }
}
for (const group of fs.readdirSync(path.join(root, 'modules'))) {
    assert.ok(fs.existsSync(path.join(root, 'modules', group, 'doc', 'README.md')), `${group} needs an entry document`);
}
const { BACKEND_ROOT, backendPath } = require('../../infrastructure/paths');
assert.equal(BACKEND_ROOT, root);
assert.equal(backendPath('data.sqlite'), path.join(root, 'data.sqlite'));
assert.equal(backendPath('seeds', 'categories.json'), path.join(root, 'seeds', 'categories.json'));
assert.equal(backendPath('.env'), path.join(root, '.env'));
for (const file of ['database.js', 'logger.js']) {
    assert.match(fs.readFileSync(path.join(root, 'infrastructure', file), 'utf8'), /backendPath|BACKEND_ROOT/);
}
const media = fs.readFileSync(path.join(root, 'modules/media/services/imageStorage.js'), 'utf8');
assert.match(media, /backendPath\('uploads'\)/);

const sqlSources = sources.map(relativePath).filter(file => /^(?:index\.js$|(?:http|infrastructure|modules)\/)/.test(file));
const actualCounts = {};
for (const relative of sqlSources.sort()) {
    const source = fs.readFileSync(path.join(root, relative), 'utf8');
    if (/^modules\/[^/]+\/stores\//.test(relative)) {
        assert.doesNotMatch(source, /\brequire\s*\(\s*['"][^'"]*infrastructure\/database(?:\.js)?['"]/, `${relative} must receive tx from its caller`);
        assert.doesNotMatch(source, /\basync\s+(?:function\b|\*?\s*[$\w]+\s*(?:=>|\())|\basync\s*\(/, `${relative} must use synchronous functions`);
        continue;
    }
    if (relative.startsWith('infrastructure/') || relative.endsWith('Schema.js')) continue;
    const count = countSqlCalls(source);
    if (count) actualCounts[relative] = count;
}

function relativePath(file) {
    return path.relative(root, file).split(path.sep).join('/');
}

function countSqlCalls(source) {
    const calls = [
        /\.\s*(?:prepare|transaction|pragma)\s*\(/g,
        // RegExp and Redis also have exec methods.
        /\b(?:db|database|rawDb|raw|sql|_raw)\s*\.\s*exec\s*\(/g,
        /\bdb\s*\.\s*(?:run|get|all)\s*\(/g,
        /\b(?:client|tx)\s*\.\s*(?:one|all|run|insert|each)\s*\(/g
    ];
    return calls.reduce((total, pattern) => total + (source.match(pattern)?.length ?? 0), 0);
}

const baselinePath = path.join(__dirname, 'sql_boundary_baseline.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const updateBaseline = process.argv.includes('--update-sql-baseline');
const increases = [];
const decreases = [];
for (const file of [...new Set([...Object.keys(baseline), ...Object.keys(actualCounts)])].sort()) {
    const previous = baseline[file] ?? 0;
    const actual = actualCounts[file] ?? 0;
    if (previous === actual) continue;
    const changes = actual > previous ? increases : decreases;
    changes.push(`${file}: baseline ${previous}, actual ${actual}`);
}
if (increases.length || (decreases.length && !updateBaseline)) {
    const guidance = increases.length
        ? 'Move new SQL calls into a store.'
        : 'Run node tests/infrastructure/test_structure.js --update-sql-baseline to record removals.';
    assert.fail(['SQL boundary counts changed.', ...increases, ...decreases, guidance].join('\n'));
}

// Relative documentation links are part of the navigable module contract.
for (const file of walk(root).filter(file => file.endsWith('.md'))) {
    for (const [, link] of fs.readFileSync(file, 'utf8').matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        if (/^(?:https?:|#|mailto:)/.test(link)) continue;
        const target = link.split('#')[0];
        assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${path.relative(root, file)} links to missing ${link}`);
    }
}
if (updateBaseline) fs.writeFileSync(baselinePath, JSON.stringify(actualCounts, null, 2) + '\n');
console.log(`Structure checks passed: ${sources.length} JS files, relative imports, module docs, resource roots, doc links and SQL boundaries.`);
