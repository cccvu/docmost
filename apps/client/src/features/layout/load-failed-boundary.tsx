import { Component, type ReactNode } from "react";

/**
 * CCC: the boundary a lazy dialog renders its chunk under. A load that `lazyWithReload` could not recover by a reload
 * (and any other render error of the dialog) shows `fallback` in its place instead of reaching the app's boundary.
 */
export class LoadFailed extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
