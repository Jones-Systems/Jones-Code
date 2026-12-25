"use strict";

// The file work behind `restore` and `set-aside`. Every step adds a name or moves one and none
// replaces a file, so a kill anywhere loses nothing and the next run goes by what it finds.

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const F = require("./files.cjs");
const { isDatabase, COMPANIONS } = require("./native.cjs");

const inode = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ino;
const sameFile = (a, b) => inode(a) !== undefined && inode(a) === inode(b);
const privateParent = (file) => fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

// Unlike a rename, a link refuses to replace a file that a server has made there meanwhile.
function putInPlace(copy, live, database = live) {
  privateParent(live);
  fs.linkSync(copy, live);
  // A -wal comes before its database. If a server has just made a new one, SQLite would read this
  // -wal as part of that.
  if (live !== database && fs.existsSync(database)) {
    dropSecondName(live, copy);
    throw new Error("The server was started meanwhile");
  }
  F.syncDirectory(path.dirname(live));
  fs.unlinkSync(copy);
}
// What a kill between the two leaves behind.
function dropSecondName(copy, live) {
  if (sameFile(copy, live)) fs.unlinkSync(copy);
}

// Moves a database with everything beside it, or one other file, into a new folder. The companions
// get their second name first: SQLite deletes a -wal or -journal it finds without its database. That
// goes too when only companions are left, because a server may be making a new database beside them.
function moveAside(home, database, names, folder) {
  const live = (name) => path.join(home, name);
  const kept = (name) => path.join(folder, name);
  const directory = path.dirname(kept(database));
  privateParent(kept(database));
  for (const name of names) if (name !== database) fs.linkSync(live(name), kept(name));
  F.syncDirectory(directory);
  if (fs.existsSync(live(database))) fs.renameSync(live(database), kept(database));
  if (isDatabase(database))
    for (const suffix of COMPANIONS) finishCompanion(live, kept, database, `${database}${suffix}`);
  F.syncDirectory(directory);
  F.syncDirectory(path.dirname(live(database)));
}
function finishCompanion(live, kept, database, name) {
  if (sameFile(live(name), kept(name))) {
    // Only a name that is proved to be a second one goes. A server started since may own it.
    const second = `${kept(name)}.second-name`;
    fs.renameSync(live(name), second);
    if (sameFile(second, kept(name))) fs.unlinkSync(second);
    else putInPlace(second, live(name));
  } else if (!fs.existsSync(live(database))) {
    // A server used the database after the link was made, so what is beside it now belongs to it.
    if (fs.existsSync(kept(name))) fs.renameSync(kept(name), `${kept(name)}.earlier`);
    if (fs.existsSync(live(name))) fs.renameSync(live(name), kept(name));
  }
}

// Putting a backup back needs links, and those do not work across mounts or on every file system.
function proveMovable(home, directories) {
  const probe = path.join(home, `.server-swap-probe-${process.pid}-${Date.now()}`);
  fs.closeSync(fs.openSync(probe, "wx", 0o600));
  try {
    for (const directory of directories) {
      if (!fs.existsSync(path.join(home, directory))) continue;
      const link = path.join(home, directory, path.basename(`${probe}-link`));
      try {
        fs.linkSync(probe, link);
      } catch (error) {
        throw new Error(
          `Nothing was moved, because files cannot be linked from ${home} to its ${directory} folder, and putting a backup back needs that. Both have to be on one file system that has hard links: ${error.message}`,
          { cause: error },
        );
      }
      fs.unlinkSync(link);
    }
  } finally {
    fs.unlinkSync(probe);
  }
}

function copyVerified(source, destination, { sha256, mode }) {
  privateParent(destination);
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(destination, mode);
  const fd = fs.openSync(destination, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  F.verifyArtifact({ path: destination, sha256 });
}

// A copy with a second name is already in place somewhere, so writing to one would change the other.
function isCopy(file, sha256) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return Boolean(st?.isFile()) && st.nlink === 1 && F.hashFile(file) === sha256;
}

// What SQLite says is wrong with a database, or undefined. Without a -wal that holds data SQLite may
// treat the file as immutable, and then it makes no -wal or -shm of its own beside it.
function damageOf(file) {
  const { DatabaseSync } = require("node:sqlite");
  const url = pathToFileURL(file);
  if (!fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size)
    url.searchParams.set("immutable", "1");
  try {
    const db = new DatabaseSync(url, { readOnly: true });
    try {
      const { integrity_check: answer } = db.prepare("PRAGMA integrity_check(1)").get();
      return answer === "ok" ? undefined : answer;
    } finally {
      db.close();
    }
  } catch (error) {
    return error.message;
  }
}

module.exports = {
  moveAside,
  putInPlace,
  sameFile,
  dropSecondName,
  proveMovable,
  copyVerified,
  isCopy,
  damageOf,
};
