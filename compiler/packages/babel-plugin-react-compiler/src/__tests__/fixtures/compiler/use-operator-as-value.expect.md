
## Input

```javascript
import {use} from 'react';

const FirstCell = React.createContext(null);
const SecondCell = React.createContext(null);
const Cells = React.createContext([FirstCell, SecondCell]);

function Table({table}) {
  const reads = {read: use};
  return (
    <ul>
      {use(table)
        .map(reads.read)
        .map(store => {
          return <Cell key={store.id} store={store} />;
        })}
    </ul>
  );
}

function Cell({store}) {
  return <li>{store.name}</li>;
}

function App({name}) {
  return (
    <FirstCell.Provider value={{id: 1, name}}>
      <SecondCell.Provider value={{id: 2, name: 'fixed'}}>
        <Table table={Cells} />
      </SecondCell.Provider>
    </FirstCell.Provider>
  );
}

export const FIXTURE_ENTRYPOINT = {
  fn: App,
  params: [{name: 'A'}],
  sequentialRenders: [{name: 'A'}, {name: 'B'}, {name: 'C'}],
};

```

## Code

```javascript
import { c as _c } from "react/compiler-runtime";
import { use } from "react";

const FirstCell = React.createContext(null);
const SecondCell = React.createContext(null);
const Cells = React.createContext([FirstCell, SecondCell]);

function Table(t0) {
  const $ = _c(2);
  const { table } = t0;
  const reads = { read: use };

  const t1 = use(table).map(reads.read).map(_temp);
  let t2;
  if ($[0] !== t1) {
    t2 = <ul>{t1}</ul>;
    $[0] = t1;
    $[1] = t2;
  } else {
    t2 = $[1];
  }
  return t2;
}
function _temp(store) {
  return <Cell key={store.id} store={store} />;
}

function Cell(t0) {
  const $ = _c(2);
  const { store } = t0;
  let t1;
  if ($[0] !== store.name) {
    t1 = <li>{store.name}</li>;
    $[0] = store.name;
    $[1] = t1;
  } else {
    t1 = $[1];
  }
  return t1;
}

function App(t0) {
  const $ = _c(5);
  const { name } = t0;
  let t1;
  if ($[0] !== name) {
    t1 = { id: 1, name };
    $[0] = name;
    $[1] = t1;
  } else {
    t1 = $[1];
  }
  let t2;
  if ($[2] === Symbol.for("react.memo_cache_sentinel")) {
    t2 = (
      <SecondCell.Provider value={{ id: 2, name: "fixed" }}>
        <Table table={Cells} />
      </SecondCell.Provider>
    );
    $[2] = t2;
  } else {
    t2 = $[2];
  }
  let t3;
  if ($[3] !== t1) {
    t3 = <FirstCell.Provider value={t1}>{t2}</FirstCell.Provider>;
    $[3] = t1;
    $[4] = t3;
  } else {
    t3 = $[4];
  }
  return t3;
}

export const FIXTURE_ENTRYPOINT = {
  fn: App,
  params: [{ name: "A" }],
  sequentialRenders: [{ name: "A" }, { name: "B" }, { name: "C" }],
};

```
      
### Eval output
(kind: ok) <ul><li>A</li><li>fixed</li></ul>
<ul><li>B</li><li>fixed</li></ul>
<ul><li>C</li><li>fixed</li></ul>