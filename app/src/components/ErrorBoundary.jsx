import React from 'react';

const changed = (a = [], b = []) => a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));

// A part of the window that throws while rendering shows what broke instead of
// leaving the window empty. A change of `resetKeys` tries the part again.
export class ErrorBoundary extends React.Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidUpdate(previous) {
    if (this.state.error && changed(previous.resetKeys, this.props.resetKeys)) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return this.props.fallback({ error, reset: () => this.setState({ error: null }) });
  }
}
