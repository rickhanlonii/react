# use(store) benchmark results

2026-10-31T03:52:07.216Z · Apple M4 Max

## Headline (store + compiler vs each library's best configuration)

| N | CPU | store vs redux · selection | store vs zustand · selection | store-single vs redux · selection | store vs redux · entity | store vs redux · inline conditional | store vs redux · child conditional |
|---|---|---|---|---|---|---|---|
| 100 | 1× | 2.0× faster | 1.0× faster | 2.4× faster | 5.3× faster | 5.7× faster | 5.4× faster |
| 100 | 4× | 1.9× faster | tie | 2.2× faster | 4.9× faster | 4.9× faster | 5.0× faster |
| 1000 | 1× | 1.8× faster | 1.1× faster | 2.0× faster | 9.0× faster | 5.6× faster | 5.5× faster |
| 1000 | 4× | 2.3× faster | 1.0× faster | 2.7× faster | 10.4× faster | 5.8× faster | 5.2× faster |
| 10000 | 1× | 2.8× faster | 1.2× faster | 2.5× faster | 19.4× faster | 10.5× faster | 10.1× faster |
| 10000 | 4× | 3.5× faster | 1.5× faster | 3.0× faster | 18.0× faster | 13.1× faster | 12.7× faster |
