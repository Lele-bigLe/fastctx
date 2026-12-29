//! Shared positive/negative path-glob filtering for file tools.

use globset::{GlobBuilder, GlobMatcher, GlobSet, GlobSetBuilder};
use schemars::JsonSchema;
use serde::Deserialize;
use std::path::Path;

/// One glob or an ordered collection of globs.
///
/// A leading `!` marks an exclusion. Exclusions always veto a match; when at
/// least one inclusion is present, a path must match an inclusion first.
///
/// Parameters of this type publish the array form alone, because a union is the
/// one construct no provider's tool-schema subset accepts; see `crate::tool_schema`.
/// Both forms still deserialize, so callers written against either keep working.
#[derive(Clone, Debug, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum GlobPatterns {
    One(String),
    Many(Vec<String>),
}

impl GlobPatterns {
    fn values(&self) -> &[String] {
        match self {
            Self::One(pattern) => std::slice::from_ref(pattern),
            Self::Many(patterns) => patterns,
        }
    }
}

/// A compiled path filter whose exclusions take precedence over inclusions.
pub(crate) struct PathGlobFilter {
    inclusions: Option<GlobSet>,
    exclusions: Option<GlobSet>,
    directory_patterns: Vec<Vec<Option<GlobMatcher>>>,
    excluded_trees: Option<GlobSet>,
}

impl PathGlobFilter {
    pub(crate) fn compile(
        patterns: &GlobPatterns,
        literal_separator: bool,
    ) -> Result<Self, String> {
        let patterns = patterns.values();
        if patterns.is_empty() {
            return Err("the pattern list is empty".to_string());
        }

        let mut inclusions = GlobSetBuilder::new();
        let mut exclusions = GlobSetBuilder::new();
        let mut inclusion_count = 0_usize;
        let mut exclusion_count = 0_usize;
        let mut directory_patterns = Vec::new();
        let mut excluded_trees = GlobSetBuilder::new();
        let mut tree_count = 0;

        for raw in patterns {
            let (excluded, pattern) = match raw.strip_prefix('!') {
                Some("") => return Err("`!` must be followed by a glob pattern".to_string()),
                Some(pattern) => (true, pattern),
                None => (false, raw.as_str()),
            };
            let glob = GlobBuilder::new(pattern)
                .literal_separator(literal_separator)
                .build()
                .map_err(|error| error.to_string())?;
            if excluded {
                exclusions.add(glob);
                exclusion_count += 1;
                // Only a complete subtree exclusion can veto a directory.
                if let Some(tree) = pattern.strip_suffix("/**")
                    && !tree.is_empty()
                    && !tree.contains(['\\', '[', '{'])
                    && !tree.ends_with("/**")
                    && tree != "**"
                {
                    excluded_trees.add(
                        GlobBuilder::new(tree)
                            .literal_separator(literal_separator)
                            .build()
                            .map_err(|error| error.to_string())?,
                    );
                    tree_count += 1;
                }
            } else {
                inclusions.add(glob);
                inclusion_count += 1;
                // After an uncertain component, only the file matcher decides.
                let mut parts = Vec::new();
                for part in pattern.split('/') {
                    if part.contains("**")
                        || part.contains(['\\', '['])
                        || (!literal_separator && part.contains(['*', '?', '{']))
                    {
                        parts.push(None);
                        break;
                    }
                    // A brace alternative spanning multiple components cannot be pruned here.
                    let Ok(component) = GlobBuilder::new(part).literal_separator(true).build()
                    else {
                        parts.push(None);
                        break;
                    };
                    parts.push(Some(component.compile_matcher()));
                }
                directory_patterns.push(parts);
            }
        }

        Ok(Self {
            inclusions: build_set(inclusions, inclusion_count)?,
            exclusions: build_set(exclusions, exclusion_count)?,
            directory_patterns,
            excluded_trees: build_set(excluded_trees, tree_count)?,
        })
    }

    pub(crate) fn directory_filter(
        &self,
        root: &Path,
    ) -> impl Fn(&ignore::DirEntry) -> bool + use<> {
        let root = root.to_path_buf();
        let patterns = self.directory_patterns.clone();
        let excluded = self.excluded_trees.clone();
        let unrestricted = patterns.is_empty() || patterns.iter().any(|p| p[0].is_none());
        move |entry| {
            if unrestricted && excluded.is_none() {
                return true;
            }
            if entry.depth() == 0 || !entry.file_type().is_some_and(|ty| ty.is_dir()) {
                return true;
            }
            let Ok(relative) = entry.path().strip_prefix(&root) else {
                return true;
            };
            let directory = crate::paths::display_path(relative);
            if excluded
                .as_ref()
                .is_some_and(|set| set.is_match(&directory))
            {
                return false;
            }
            unrestricted
                || patterns.iter().any(|parts| {
                    let mut pattern = parts.iter();
                    for name in directory.split('/') {
                        match pattern.next() {
                            Some(None) => return true,
                            Some(Some(part)) if part.is_match(name) => (),
                            _ => return false,
                        }
                    }
                    pattern.next().is_some()
                })
        }
    }

    pub(crate) fn is_match(&self, path: impl AsRef<Path>) -> bool {
        let path = path.as_ref();
        let included = self
            .inclusions
            .as_ref()
            .is_none_or(|patterns| patterns.is_match(path));
        included
            && self
                .exclusions
                .as_ref()
                .is_none_or(|patterns| !patterns.is_match(path))
    }
}

fn build_set(builder: GlobSetBuilder, count: usize) -> Result<Option<GlobSet>, String> {
    if count == 0 {
        Ok(None)
    } else {
        builder.build().map(Some).map_err(|error| error.to_string())
    }
}
