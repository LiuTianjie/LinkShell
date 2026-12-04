function stripQuotes(value) {
  const raw = String(value ?? "").trim();
  return raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
}

function resolveDevelopmentTeam(config, fallback = "L95PYLFT86") {
  const fromConfig = typeof config?.ios?.appleTeamId === "string" ? config.ios.appleTeamId.trim() : "";
  const fromEnv = typeof process.env.APPLE_TEAM_ID === "string" ? process.env.APPLE_TEAM_ID.trim() : "";
  return fromConfig || fromEnv || fallback;
}

function targetBuildConfigs(proj, target) {
  if (!target?.buildConfigurationList) return [];
  const configLists = proj.pbxXCConfigurationList?.() || proj.hash?.project?.objects?.XCConfigurationList || {};
  const buildConfigs = proj.pbxXCBuildConfigurationSection?.() || proj.hash?.project?.objects?.XCBuildConfiguration || {};
  const list = configLists[target.buildConfigurationList];
  if (!list?.buildConfigurations) return [];
  return list.buildConfigurations
    .map((entry) => buildConfigs[entry.value])
    .filter((bc) => bc && typeof bc === "object");
}

function isWatchTarget(proj, target) {
  if (!target || typeof target !== "object") return false;
  const name = stripQuotes(target.name);
  const productType = stripQuotes(target.productType);
  if (name === "LinkShellWatch" || name === "LinkShellWatchWidgets") return true;
  if (productType.includes("watchkit")) return true;
  for (const bc of targetBuildConfigs(proj, target)) {
    const sdk = stripQuotes(bc.buildSettings?.SDKROOT).toLowerCase();
    const bid = stripQuotes(bc.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER);
    if (sdk === "watchos" || bid.includes(".watchkitapp")) return true;
  }
  return false;
}

function listNativeTargets(proj) {
  const section = proj.pbxNativeTargetSection?.() || proj.hash?.project?.objects?.PBXNativeTarget || {};
  const project = proj.getFirstProject?.()?.firstProject;
  const orderedIds = (project?.targets || []).map((entry) => entry.value).filter((id) => section[id]?.isa === "PBXNativeTarget");
  const seen = new Set(orderedIds);
  const out = orderedIds.map((uuid) => ({ uuid, target: section[uuid] }));
  for (const [uuid, target] of Object.entries(section)) {
    if (seen.has(uuid) || !target || typeof target !== "object" || target.isa !== "PBXNativeTarget") continue;
    out.push({ uuid, target });
  }
  return out;
}

function findTargetByName(proj, name) {
  const needle = stripQuotes(name);
  return listNativeTargets(proj).find(({ target }) => stripQuotes(target.name) === needle) || null;
}

/**
 * Finds the main iOS application target deterministically regardless of target ordering in pbxproj.
 * Matches `com.apple.product-type.application` + `PRODUCT_BUNDLE_IDENTIFIER` (excluding watchOS),
 * with safe fallback for minimal synthetic test fixtures.
 */
function findMainAppTarget(proj, bundleId) {
  const targets = listNativeTargets(proj);
  const normalizedBundleId = stripQuotes(bundleId);

  const isIosAppTarget = (target) =>
    stripQuotes(target.productType) === "com.apple.product-type.application" && !isWatchTarget(proj, target);

  if (normalizedBundleId) {
    const exact = targets.find(({ target }) => {
      if (!isIosAppTarget(target)) return false;
      return targetBuildConfigs(proj, target).some(
        (bc) => stripQuotes(bc.buildSettings?.PRODUCT_BUNDLE_IDENTIFIER) === normalizedBundleId,
      );
    });
    if (exact) return exact;
  }

  const anyIosApp = targets.find(({ target }) => isIosAppTarget(target));
  if (anyIosApp) return anyIosApp;

  const syntheticHost = targets.find(({ target }) => {
    if (isWatchTarget(proj, target)) return false;
    const productType = stripQuotes(target.productType);
    const name = stripQuotes(target.name);
    return !productType.includes("extension") && name !== "LinkShellLiveActivity";
  });
  if (syntheticHost) return syntheticHost;

  const first = proj.getFirstTarget?.();
  if (first?.uuid && first?.firstTarget) {
    return { uuid: first.uuid, target: first.firstTarget };
  }
  throw new Error("Could not locate main iOS application target in Xcode project");
}

function ensureGroup(proj, name, initialFiles = []) {
  const objects = proj.hash.project.objects;
  objects.PBXGroup ||= {};
  const needle = stripQuotes(name);
  const existingId = Object.keys(objects.PBXGroup).find((key) => {
    const group = objects.PBXGroup[key];
    return group && typeof group === "object" && group.isa === "PBXGroup" &&
      (stripQuotes(group.name) === needle || stripQuotes(group.path) === needle);
  });
  if (existingId) return existingId;
  const group = proj.addPbxGroup(initialFiles, name, name);
  proj.addToPbxGroup(group.uuid, proj.getFirstProject().firstProject.mainGroup);
  return group.uuid;
}

/**
 * Wraps `proj.addTarget` while stripping the spurious CopyFiles phase that `node-xcode`
 * unconditionally attaches to `proj.getFirstTarget()` for `app_extension` targets.
 */
function createTargetClean(proj, name, type, subfolder, bundleId) {
  const objects = proj.hash.project.objects;
  objects.PBXTargetDependency ||= {};
  objects.PBXContainerItemProxy ||= {};
  objects.PBXCopyFilesBuildPhase ||= {};
  const firstTargetUuid = proj.getFirstTarget?.()?.uuid;
  const firstTarget = firstTargetUuid ? objects.PBXNativeTarget[firstTargetUuid] : undefined;
  const beforePhases = firstTarget ? [...(firstTarget.buildPhases || [])] : [];
  const beforePhaseIds = new Set(beforePhases.map((entry) => entry.value));
  const beforeDeps = firstTarget ? [...(firstTarget.dependencies || [])] : [];

  const created = proj.addTarget(name, type, subfolder, bundleId);

  if (firstTarget) {
    for (const added of (firstTarget.buildPhases || []).filter((entry) => !beforePhaseIds.has(entry.value))) {
      const phase = objects.PBXCopyFilesBuildPhase?.[added.value];
      if (phase?.files) {
        for (const fileEntry of phase.files) {
          delete objects.PBXBuildFile?.[fileEntry.value];
          delete objects.PBXBuildFile?.[`${fileEntry.value}_comment`];
        }
      }
      delete objects.PBXCopyFilesBuildPhase?.[added.value];
      delete objects.PBXCopyFilesBuildPhase?.[`${added.value}_comment`];
    }
    firstTarget.buildPhases = beforePhases;
    firstTarget.dependencies = beforeDeps;
  }

  return { uuid: created.uuid, target: objects.PBXNativeTarget[created.uuid] };
}

function findCopyFilesPhase(proj, targetId, phaseName) {
  const objects = proj.hash.project.objects;
  const parent = objects.PBXNativeTarget?.[targetId];
  if (!parent) return null;
  const needle = stripQuotes(phaseName);
  for (const entry of parent.buildPhases || []) {
    const phase = objects.PBXCopyFilesBuildPhase?.[entry.value];
    if (phase && typeof phase === "object" && stripQuotes(phase.name) === needle) {
      return { uuid: entry.value, phase };
    }
  }
  return null;
}

function ensureCopyFilesPhase(proj, parentId, childId, options) {
  const { name, dstSubfolderSpec, dstPath = '""', attributes = ["RemoveHeadersOnCopy"] } = options;
  const objects = proj.hash.project.objects;
  objects.PBXCopyFilesBuildPhase ||= {};
  objects.PBXBuildFile ||= {};
  const parent = objects.PBXNativeTarget[parentId];
  const child = objects.PBXNativeTarget[childId];
  if (!parent || !child) {
    throw new Error(`Missing target for CopyFiles phase "${name}"`);
  }

  const found = findCopyFilesPhase(proj, parentId, name);
  let phase;
  if (found) {
    phase = found.phase;
    phase.dstSubfolderSpec = dstSubfolderSpec;
    phase.dstPath = dstPath;
  } else {
    const added = proj.addBuildPhase([], "PBXCopyFilesBuildPhase", name, parentId);
    phase = added.buildPhase;
    phase.dstSubfolderSpec = dstSubfolderSpec;
    phase.dstPath = dstPath;
  }

  phase.files ||= [];
  const existingFile = phase.files.find((entry) => objects.PBXBuildFile[entry.value]?.fileRef === child.productReference);
  if (existingFile) {
    objects.PBXBuildFile[existingFile.value].settings = { ATTRIBUTES: [...attributes] };
  } else {
    const id = proj.generateUuid();
    objects.PBXBuildFile[id] = {
      isa: "PBXBuildFile",
      fileRef: child.productReference,
      settings: { ATTRIBUTES: [...attributes] },
    };
    const childProductComment = `${stripQuotes(child.name)} in ${name}`;
    objects.PBXBuildFile[`${id}_comment`] = childProductComment;
    phase.files.push({ value: id, comment: childProductComment });
  }
  return phase;
}

function ensureTargetDependency(proj, parentId, childId) {
  const objects = proj.hash.project.objects;
  objects.PBXTargetDependency ||= {};
  objects.PBXContainerItemProxy ||= {};
  const parent = objects.PBXNativeTarget[parentId];
  if (!parent) return;
  parent.dependencies ||= [];
  const exists = parent.dependencies.some(({ value }) => objects.PBXTargetDependency[value]?.target === childId);
  if (!exists) {
    proj.addTargetDependency(parentId, [childId]);
  }
}

function ensureSourceFile(proj, targetId, groupId, filename) {
  const group = proj.getPBXGroupByKey(groupId);
  const refs = proj.pbxFileReferenceSection();
  let fileRef = group?.children?.find(({ value }) => stripQuotes(refs[value]?.path) === filename)?.value;
  if (!fileRef) fileRef = proj.addFile(filename, groupId).fileRef;

  if (!targetId) return fileRef;
  const sources = proj.hash.project.objects.PBXSourcesBuildPhase || {};
  const files = proj.pbxBuildFileSection();
  const target = proj.pbxNativeTargetSection()[targetId];
  if (!target) return fileRef;
  const present = (target.buildPhases || []).some(({ value }) =>
    sources[value]?.files?.some((file) => files[file.value]?.fileRef === fileRef),
  );
  if (present) return fileRef;
  if (!(target.buildPhases || []).some(({ value }) => sources[value])) {
    proj.addBuildPhase([], "PBXSourcesBuildPhase", "Sources", targetId);
  }
  // Share the grouped file reference, but give each target its own build file.
  // addBuildPhase(paths) creates ungrouped references and reuses build files.
  const file = { uuid: proj.generateUuid(), fileRef, basename: filename, group: "Sources", target: targetId };
  proj.addToPbxBuildFileSection(file);
  proj.addToPbxSourcesBuildPhase(file);
  return fileRef;
}

module.exports = {
  stripQuotes,
  resolveDevelopmentTeam,
  findTargetByName,
  findMainAppTarget,
  ensureGroup,
  createTargetClean,
  findCopyFilesPhase,
  ensureCopyFilesPhase,
  ensureTargetDependency,
  ensureSourceFile,
};
