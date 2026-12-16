#!/usr/bin/env bash
set -euo pipefail

# Build standalone HTML + Android APK, run all tests, then publish to GitHub Pages & Releases.
cd "$(dirname "$0")/.."

echo "1/4 Building standalone HTML..."
npm run build:standalone

echo "2/4 Building Android APK..."
./platform/android/build-apk.sh

echo "3/4 Running automated test suite..."
npm test

REPO_NAME="${1:-creator-studio}"
OWNER="$(gh api user --jq .login)"
echo "4/4 Publishing to GitHub ($OWNER/$REPO_NAME)..."

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git init -b main
fi

if ! gh repo view "$OWNER/$REPO_NAME" >/dev/null 2>&1; then
  gh repo create "$OWNER/$REPO_NAME" --public --source=. --remote=origin
fi

# Prepare gh-pages folder
rm -rf .gh-pages-tmp
mkdir -p .gh-pages-tmp
cp dist/CreatorStudio-standalone.html .gh-pages-tmp/index.html
cp dist/CreatorStudio-debug.apk .gh-pages-tmp/CreatorStudio-debug.apk

git add -A
git commit -m "Build & publish CreatorStudio $(date +%Y-%m-%d_%H-%M)" || true
git push -u origin main

# Push gh-pages branch
git subtree split --prefix .gh-pages-tmp -b gh-pages-deploy 2>/dev/null || true
if [ -d .gh-pages-tmp ]; then
  (
    cd .gh-pages-tmp
    git init -b gh-pages
    git add -A
    git commit -m "Deploy web build"
    git push -f "https://github.com/$OWNER/$REPO_NAME.git" gh-pages
  )
  rm -rf .gh-pages-tmp
fi

TAG="v$(date +%Y.%m.%d-%H%M)"
gh release create "$TAG" dist/CreatorStudio-debug.apk dist/CreatorStudio-standalone.html \
  --title "CreatorStudio $TAG" \
  --notes "Automated build: Standalone HTML + Android APK"

echo "Published!"
echo "Web URL (once Pages enables): https://$OWNER.github.io/$REPO_NAME/"
echo "APK Release: https://github.com/$OWNER/$REPO_NAME/releases/tag/$TAG"
