import { beforeEach, describe, expect, it } from "vitest";
import { config } from "../../../src/config.js";
import {
  getLegacyProjectFolderExclusion,
  hasProjectFolderFilter,
  isProjectFolderAllowed,
} from "../../../src/app/services/project-folder-filter.js";

describe("project folder filter", () => {
  beforeEach(() => {
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    config.bot.excludedProjectPaths = [];
  });

  it("allows all folders with no new filters and keeps legacy exclusions exact", () => {
    config.bot.excludedProjectPaths = ["/var/work"];
    expect(hasProjectFolderFilter()).toBe(false);
    expect(isProjectFolderAllowed("/var/work")).toBe(true);
    const excluded = getLegacyProjectFolderExclusion();
    expect(excluded?.("/var/work/")).toBe(true);
    expect(excluded?.("/var/work/child")).toBe(false);
  });

  it("matches normalized path components and lets exclusions win", () => {
    config.projectFolders.include = ["/srv/work/", "/shared/private/reinclude"];
    config.projectFolders.exclude = ["/srv/work/private", "/shared/private"];
    expect(isProjectFolderAllowed("/srv/work")).toBe(true);
    expect(isProjectFolderAllowed("/srv/work/..cache")).toBe(true);
    expect(isProjectFolderAllowed("/srv/work/private/../live")).toBe(true);
    expect(isProjectFolderAllowed("/srv/work/private/sub")).toBe(false);
    expect(isProjectFolderAllowed("/shared/private/reinclude")).toBe(false);
    expect(isProjectFolderAllowed("/srv/work\\neighbour")).toBe(false);
    expect(isProjectFolderAllowed("/srv/worker")).toBe(false);
    expect(isProjectFolderAllowed("/srv/Work")).toBe(false);
    expect(isProjectFolderAllowed(undefined)).toBe(false);
  });

  it("uses Windows path rules for drive and UNC paths independently of the bot platform", () => {
    config.projectFolders.include = ["C:/Source", "\\\\Server\\Share"];
    config.projectFolders.exclude = ["C:\\source\\private"];
    expect(isProjectFolderAllowed("c:\\SOURCE\\one")).toBe(true);
    expect(isProjectFolderAllowed("C:/source/Private/api")).toBe(false);
    expect(isProjectFolderAllowed("C:/SourceSibling")).toBe(false);
    expect(isProjectFolderAllowed("D:/Source")).toBe(false);
    expect(isProjectFolderAllowed("\\\\server\\share\\app")).toBe(true);
    expect(isProjectFolderAllowed("\\\\server\\share-two\\app")).toBe(false);
  });

  it("matches descendants of the filesystem root and supports exclusion-only configuration", () => {
    config.projectFolders.exclude = ["/"];
    expect(isProjectFolderAllowed("/srv/work")).toBe(false);
    expect(isProjectFolderAllowed("D:/Source")).toBe(true);
  });

  it("interprets forward-slash UNC against Windows paths without changing POSIX matching", () => {
    config.projectFolders.exclude = ["//server/share/private"];
    expect(isProjectFolderAllowed("\\\\SERVER\\SHARE\\Private\\app")).toBe(false);
    expect(isProjectFolderAllowed("/server/share/Private/app")).toBe(true);
    expect(isProjectFolderAllowed("/server/share/private/app")).toBe(false);
    config.projectFolders.exclude = ["\\\\server\\share\\private"];
    expect(isProjectFolderAllowed("//SERVER/SHARE/Private/app")).toBe(false);
  });
});
